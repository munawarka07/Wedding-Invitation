# Wedding Invitation Generator

Live generator: **https://munawarka07.github.io/Wedding-Invitation/**

## How it works
1. Share the generator link and an **access code** with the couple.
2. They fill in their details, pick one of 15 designs, add and trim a song, and tap **Publish invitation**.
3. The invitation is saved here as `i/<link-name>/` and goes live at
   `https://munawarka07.github.io/Wedding-Invitation/i/<link-name>/` within about a minute.
4. They share it on WhatsApp straight from the generator, with a caption and optional personal "Dear …" links.
5. The day after the wedding date, the daily workflow (`.github/workflows/cleanup.yml`) deletes the folder.

## Files
| Path | What it is |
|---|---|
| `index.html` | The generator |
| `invite-template.html` | The invitation template the save service fills in |
| `i/<link-name>/` | Published invitations (`index.html`, `song.*`, `meta.json`) |
| `publish-invite.ts` | The save service (runs on Supabase project `wedding-invitations`) |
| `.github/workflows/cleanup.yml` | Daily clean-up |

## Settings
Supabase → project **wedding-invitations** → Edge Functions → Secrets:
- `GITHUB_TOKEN` – fine-grained token, only this repo, **Contents: Read and write**
- `ACCESS_CODE` – the code people need to publish. Change it any time.

Notes: deleted invitations remain in this repo's commit history. GitHub pauses scheduled
workflows in repos with no activity for 60 days; publishing an invitation counts as activity.
