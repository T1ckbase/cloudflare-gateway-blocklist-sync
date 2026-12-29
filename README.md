# Cloudflare Zero Trust Gateway OISD Sync

Automatically syncs the [OISD Small](https://oisd.nl) domain blocklist (`domainswild2`) to Cloudflare Zero Trust Gateway Lists and maintains a single DNS Block policy (`OISD Small Block`), with daily updates via GitHub Actions.

## Features

- Splits domains into 1,000-entry `DOMAIN` lists (`OISD Small - 001`, `002`, ...) and creates/updates a single `OISD Small Block` DNS policy.
- Skips unchanged lists on subsequent runs using SHA-256 content hashes stored in list descriptions.
- Checks account list capacity (`100` max minus existing unmanaged lists and reserved slots) and aborts before making changes if the list exceeds capacity.
- Safely removes the DNS policy before deleting lists during cleanup (`--delete`).
- Includes an example iOS DNS-over-HTTPS profile (`cloudflare-gateway-doh.mobileconfig`).

## Prerequisites

- Node.js 26+ and pnpm 12+
- A Cloudflare account with Zero Trust (Cloudflare One) enabled
- A Cloudflare API Token with **Account → Zero Trust → Edit** permission

## Local Usage

1. Install dependencies:

   ```bash
   pnpm install
   ```

2. Create a `.env` file in the project root:

   ```env
   CLOUDFLARE_ACCOUNT_ID=your_account_id
   CLOUDFLARE_API_TOKEN=your_api_token
   ```

   Optional environment variables:
   - `RESERVED_LIST_SLOTS` — Number of list slots kept free for other lists (default: `5`)
   - `OISD_URL` — Custom blocklist URL (default: `https://small.oisd.nl/domainswild2`)

3. Run commands:

   ```bash
   # Preview changes without modifying Cloudflare
   pnpm run sync --dry-run

   # Sync OISD Small lists and DNS Block policy
   pnpm run sync

   # Delete all lists and DNS policy managed by this script
   pnpm run sync --delete
   ```

## GitHub Actions

The workflow in `.github/workflows/sync-oisd.yaml` runs daily at `00:00 UTC` and also supports manual runs (`workflow_dispatch`, with an optional `delete` toggle).

Add the following repository secrets under **Settings → Secrets and variables → Actions**:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`

## iOS DoH Profile (Optional)

To route iPhone/iPad DNS over HTTPS through your Cloudflare Gateway location:

1. Replace `your-gateway-subdomain` in `cloudflare-gateway-doh.mobileconfig` with your DNS location's DoH subdomain from the Cloudflare One dashboard.
2. Transfer the file to your device and install it via **Settings → General → VPN & Device Management**.
3. Select **Cloudflare Gateway DoH** under **Settings → General → VPN & Device Management → DNS**.
