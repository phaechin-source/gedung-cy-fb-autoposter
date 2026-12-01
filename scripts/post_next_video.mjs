import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const STATE_PATH = path.join(REPO_ROOT, "posted_videos.json");

const FB_PAGE_ID = (process.env.FB_PAGE_ID || "399965073209715").trim();
const FB_PAGE_ACCESS_TOKEN = (process.env.FB_PAGE_ACCESS_TOKEN || "").trim();
const FB_GRAPH_VERSION = (process.env.FB_GRAPH_VERSION || "v22.0").trim();
const GDRIVE_FOLDER_ID = (
  process.env.GDRIVE_FOLDER_ID || "1OrVBEDFu5h7V64ToxnfXbufPKaIg4MLy"
).trim();
const GDRIVE_API_KEY = (process.env.GDRIVE_API_KEY || "").trim();
const GDRIVE_SERVICE_ACCOUNT_JSON = (
  process.env.GDRIVE_SERVICE_ACCOUNT_JSON || ""
).trim();
const DRY_RUN = String(process.env.DRY_RUN || "false").toLowerCase() === "true";

function base64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getGoogleDriveAuth() {
  if (GDRIVE_SERVICE_ACCOUNT_JSON) {
    const creds = JSON.parse(GDRIVE_SERVICE_ACCOUNT_JSON);
    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claimSet = base64Url(
      JSON.stringify({
        iss: creds.client_email,
        scope: "https://www.googleapis.com/auth/drive.readonly",
        aud: creds.token_uri || "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      })
    );
    const unsigned = `${header}.${claimSet}`;
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(unsigned);
    signer.end();
    const signature = signer
      .sign(creds.private_key, "base64")
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");

    const res = await fetch(
      creds.token_uri || "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: `${unsigned}.${signature}`,
        }),
      }
    );
    if (!res.ok) {
      throw new Error(
        `Google Service Account token request failed (${res.status}): ${await res.text()}`
      );
    }
    const data = await res.json();
    return { mode: "service_account", accessToken: data.access_token };
  }

  if (GDRIVE_API_KEY) {
    return { mode: "api_key", apiKey: GDRIVE_API_KEY };
  }

  throw new Error(
    "Missing Google Drive credentials. Set GDRIVE_API_KEY (for a public folder) or GDRIVE_SERVICE_ACCOUNT_JSON."
  );
}

async function listDriveMp4Files(folderId, auth) {
  const files = [];
  let pageToken = "";

  do {
    const url = new URL("https://www.googleapis.com/drive/v3/files");
    url.searchParams.set(
      "q",
      `'${folderId}' in parents and trashed = false`
    );
    url.searchParams.set(
      "fields",
      "nextPageToken,files(id,name,mimeType,size,createdTime)"
    );
    url.searchParams.set("pageSize", "1000");
    url.searchParams.set("supportsAllDrives", "true");
    url.searchParams.set("includeItemsFromAllDrives", "true");
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const headers = {};
    if (auth.mode === "service_account") {
      headers.Authorization = `Bearer ${auth.accessToken}`;
    } else {
      url.searchParams.set("key", auth.apiKey);
    }

    const res = await fetch(url, { headers });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(
        `Google Drive list failed (${res.status}): ${errText}`
      );
    }
    const payload = await res.json();
    for (const f of payload.files || []) {
      const isMp4 =
        f.name?.toLowerCase().endsWith(".mp4") || f.mimeType === "video/mp4";
      if (isMp4) files.push(f);
    }
    pageToken = payload.nextPageToken || "";
  } while (pageToken);

  files.sort((a, b) => a.name.localeCompare(b.name, "en"));
  return files;
}

async function downloadDriveFile(fileId, destPath, auth) {
  const url = new URL(`https://www.googleapis.com/drive/v3/files/${fileId}`);
  url.searchParams.set("alt", "media");
  url.searchParams.set("supportsAllDrives", "true");

  const headers = {};
  if (auth.mode === "service_account") {
    headers.Authorization = `Bearer ${auth.accessToken}`;
  } else {
    url.searchParams.set("key", auth.apiKey);
  }

  const res = await fetch(url, { headers });
  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Google Drive download failed for ${fileId} (${res.status}): ${errText.slice(0, 500)}`
    );
  }

  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("text/html")) {
    throw new Error(
      `Expected video bytes from Google Drive for ${fileId}, but received HTML (${contentType}). Verify folder sharing / API key.`
    );
  }

  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destPath));
  const stat = await fsp.stat(destPath);
  if (stat.size === 0) {
    throw new Error(`Downloaded file for ${fileId} is empty (0 bytes).`);
  }
  return stat.size;
}

async function uploadToFacebookPage({ filePath, fileName, caption }) {
  if (!FB_PAGE_ACCESS_TOKEN) {
    throw new Error("Missing FB_PAGE_ACCESS_TOKEN secret.");
  }

  const endpoint = `https://graph-video.facebook.com/${FB_GRAPH_VERSION}/${FB_PAGE_ID}/videos`;
  const blob = await fs.openAsBlob(filePath, { type: "video/mp4" });
  const form = new FormData();
  form.append("access_token", FB_PAGE_ACCESS_TOKEN);
  form.append("title", caption);
  form.append("description", caption);
  form.append("source", blob, fileName);

  const res = await fetch(endpoint, {
    method: "POST",
    body: form,
  });

  const bodyText = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    // Non-JSON error body
  }

  if (!res.ok || !parsed?.id) {
    const fbErr = parsed?.error
      ? `${parsed.error.type || "Error"} (${parsed.error.code || res.status}): ${parsed.error.message}`
      : bodyText.slice(0, 500);
    throw new Error(`Facebook Graph API upload failed: ${fbErr}`);
  }

  return parsed.id;
}

async function writeStepSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  await fsp.appendFile(summaryFile, `${markdown}\n`, "utf8");
}

async function main() {
  const state = JSON.parse(await fsp.readFile(STATE_PATH, "utf8"));
  if (!Array.isArray(state.posted)) state.posted = [];

  const postedIds = new Set(
    state.posted.map((e) => e.gdrive_file_id).filter(Boolean)
  );
  const postedNames = new Set(
    state.posted
      .map((e) => (e.file_name || "").trim().toLowerCase())
      .filter(Boolean)
  );

  console.log(`Listing .mp4 files in Google Drive folder ${GDRIVE_FOLDER_ID}...`);
  const driveAuth = await getGoogleDriveAuth();
  const driveFiles = await listDriveMp4Files(GDRIVE_FOLDER_ID, driveAuth);

  const unposted = driveFiles.filter(
    (f) =>
      !postedIds.has(f.id) &&
      !postedNames.has((f.name || "").trim().toLowerCase())
  );

  console.log(
    `Drive .mp4 files: ${driveFiles.length} | Already posted: ${driveFiles.length - unposted.length} | Pending: ${unposted.length}`
  );

  if (unposted.length === 0) {
    const msg =
      "All .mp4 videos currently in Google Drive folder 'Gedung CY Facebook Videos' have already been posted.";
    console.log(msg);
    await writeStepSummary(`### Facebook Auto-Poster\n\n${msg}`);
    return;
  }

  const next = unposted[0];
  const caption = next.name.replace(/\.mp4$/i, "").trim();

  console.log(`Next video selected:`);
  console.log(`  Drive ID: ${next.id}`);
  console.log(`  Caption : ${caption}`);

  if (DRY_RUN) {
    console.log("DRY_RUN=true — skipping download and Facebook upload.");
    await writeStepSummary(
      `### Facebook Auto-Poster (Dry Run)\n\n- **Next video:** ${caption}\n- **Google Drive ID:** \`${next.id}\`\n- **Pending in folder:** ${unposted.length}`
    );
    return;
  }

  const tmpPath = path.join(os.tmpdir(), `fb-upload-${next.id}.mp4`);
  try {
    console.log(`Downloading video from Google Drive (${next.id})...`);
    const bytes = await downloadDriveFile(next.id, tmpPath, driveAuth);
    console.log(
      `Downloaded ${(bytes / (1024 * 1024)).toFixed(2)} MB. Uploading to Facebook Page ${FB_PAGE_ID}...`
    );

    const facebookVideoId = await uploadToFacebookPage({
      filePath: tmpPath,
      fileName: next.name,
      caption,
    });

    const facebookUrl = `https://www.facebook.com/${FB_PAGE_ID}/videos/${facebookVideoId}`;
    const postedAt = new Date().toISOString();

    state.posted.push({
      gdrive_file_id: next.id,
      file_name: next.name,
      caption,
      facebook_video_id: facebookVideoId,
      facebook_url: facebookUrl,
      posted_at: postedAt,
    });

    await fsp.writeFile(
      STATE_PATH,
      JSON.stringify(state, null, 2) + "\n",
      "utf8"
    );

    const remaining = unposted.length - 1;
    console.log(`Posted successfully!`);
    console.log(`  Facebook Video ID: ${facebookVideoId}`);
    console.log(`  Facebook URL     : ${facebookUrl}`);
    console.log(`  Remaining pending: ${remaining}`);

    await writeStepSummary(
      [
        "### Facebook Video Posted Successfully",
        "",
        `- **Caption:** ${caption}`,
        `- **Google Drive File ID:** \`${next.id}\``,
        `- **Facebook Video URL:** ${facebookUrl}`,
        `- **Posted At (UTC):** \`${postedAt}\``,
        `- **Remaining Pending Videos:** ${remaining}`,
      ].join("\n")
    );
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("ERROR:", err.message || err);
  process.exit(1);
});
