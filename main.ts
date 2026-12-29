import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

import Cloudflare from 'cloudflare';

const OISD_URL = process.env.OISD_URL?.trim() || 'https://small.oisd.nl/domainswild2';
const LIST_NAME_PREFIX = 'OISD Small - ';
const RULE_NAME = 'OISD Small Block';
const MANAGED_TAG = 'Managed by oisd-sync';

const MAX_ITEMS_PER_LIST = 1000;
const MAX_TOTAL_LISTS = 100;
const DEFAULT_RESERVED_LIST_SLOTS = 5;
const MIN_EXPECTED_DOMAINS = 10000;
const CONCURRENCY = 10;

const DOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

type ManagedList = Cloudflare.ZeroTrust.Gateway.GatewayList & {
  id: string;
  name: string;
};

type ManagedRule = Cloudflare.ZeroTrust.Gateway.GatewayRule & {
  id: string;
};

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getReservedListSlots(): number {
  const raw = process.env.RESERVED_LIST_SLOTS?.trim();
  if (!raw) return DEFAULT_RESERVED_LIST_SLOTS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed >= MAX_TOTAL_LISTS) {
    throw new Error(`Invalid RESERVED_LIST_SLOTS="${raw}": must be an integer between 0 and ${MAX_TOTAL_LISTS - 1}`);
  }
  return parsed;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function hashDomains(domains: readonly string[]): string {
  return createHash('sha256').update(domains.join('\n')).digest('hex').slice(0, 16);
}

function normalizeExpression(expr: string): string {
  return expr.replace(/\s+/g, ' ').trim();
}

function parseSuffixNumber(name: string, prefix: string): number {
  const suffix = name.slice(prefix.length).trim();
  const num = Number.parseInt(suffix, 10);
  return Number.isNaN(num) ? Number.MAX_SAFE_INTEGER : num;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      const item = items[current];
      if (item === undefined) return;
      results[current] = await worker(item, current);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function fetchOisdDomains(): Promise<string[]> {
  console.log(`Fetching ${OISD_URL} ...`);
  const response = await fetch(OISD_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch OISD list: ${response.status} ${response.statusText}`);
  }

  const text = await response.text();
  const domainSet = new Set<string>();
  let skippedInvalid = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().toLowerCase();
    if (!line || line.startsWith('#')) continue;
    if (!DOMAIN_REGEX.test(line)) {
      skippedInvalid++;
      continue;
    }
    domainSet.add(line);
  }

  const domains = [...domainSet].sort();
  if (skippedInvalid > 0) {
    console.warn(`Skipped ${skippedInvalid} invalid domain entries.`);
  }
  if (domains.length < MIN_EXPECTED_DOMAINS) {
    throw new Error(
      `Parsed only ${domains.length} domains (minimum expected: ${MIN_EXPECTED_DOMAINS}). Aborting to avoid wiping existing lists.`,
    );
  }

  console.log(`Parsed ${domains.length} unique domains.`);
  return domains;
}

async function listAllGatewayLists(
  client: Cloudflare,
  accountId: string,
): Promise<Cloudflare.ZeroTrust.Gateway.GatewayList[]> {
  const lists: Cloudflare.ZeroTrust.Gateway.GatewayList[] = [];
  for await (const list of client.zeroTrust.gateway.lists.list({
    account_id: accountId,
  })) {
    lists.push(list);
  }
  return lists;
}

async function listAllGatewayRules(
  client: Cloudflare,
  accountId: string,
): Promise<Cloudflare.ZeroTrust.Gateway.GatewayRule[]> {
  const rules: Cloudflare.ZeroTrust.Gateway.GatewayRule[] = [];
  for await (const rule of client.zeroTrust.gateway.rules.list({
    account_id: accountId,
  })) {
    rules.push(rule);
  }
  return rules;
}

function getManagedLists(allLists: readonly Cloudflare.ZeroTrust.Gateway.GatewayList[]): {
  managed: ManagedList[];
  unmanagedCount: number;
} {
  const managed: ManagedList[] = [];
  let unmanagedCount = 0;

  for (const list of allLists) {
    if (list.id && list.name && list.name.startsWith(LIST_NAME_PREFIX) && list.type === 'DOMAIN') {
      managed.push(list as ManagedList);
    } else {
      unmanagedCount++;
    }
  }

  managed.sort(
    (a, b) =>
      parseSuffixNumber(a.name, LIST_NAME_PREFIX) - parseSuffixNumber(b.name, LIST_NAME_PREFIX) ||
      a.name.localeCompare(b.name),
  );

  return { managed, unmanagedCount };
}

function getManagedRules(allRules: readonly Cloudflare.ZeroTrust.Gateway.GatewayRule[]): ManagedRule[] {
  return allRules.filter((rule): rule is ManagedRule => Boolean(rule.id) && rule.name === RULE_NAME);
}

async function deleteManagedResources(client: Cloudflare, accountId: string, dryRun: boolean): Promise<void> {
  const [allRules, allLists] = await Promise.all([
    listAllGatewayRules(client, accountId),
    listAllGatewayLists(client, accountId),
  ]);

  const managedRules = getManagedRules(allRules);
  const { managed: managedLists } = getManagedLists(allLists);

  console.log(`Found ${managedRules.length} managed DNS rule(s) and ${managedLists.length} managed list(s) to delete.`);

  if (dryRun) {
    for (const rule of managedRules) {
      console.log(`[dry-run] Would delete rule: ${rule.name} (${rule.id})`);
    }
    for (const list of managedLists) {
      console.log(`[dry-run] Would delete list: ${list.name} (${list.id})`);
    }
    return;
  }

  // Delete rule(s) first so lists are no longer referenced before deletion
  await runWithConcurrency(managedRules, CONCURRENCY, async (rule) => {
    await client.zeroTrust.gateway.rules.delete(rule.id, {
      account_id: accountId,
    });
    console.log(`Deleted rule: ${rule.name} (${rule.id})`);
  });

  await runWithConcurrency(managedLists, CONCURRENCY, async (list) => {
    await client.zeroTrust.gateway.lists.delete(list.id, {
      account_id: accountId,
    });
    console.log(`Deleted list: ${list.name} (${list.id})`);
  });

  console.log('Cleanup complete.');
}

async function syncOisd(client: Cloudflare, accountId: string, dryRun: boolean): Promise<void> {
  const reservedListSlots = getReservedListSlots();
  const [domains, allLists, allRules] = await Promise.all([
    fetchOisdDomains(),
    listAllGatewayLists(client, accountId),
    listAllGatewayRules(client, accountId),
  ]);

  const chunks = chunkArray(domains, MAX_ITEMS_PER_LIST);
  const { managed: managedLists, unmanagedCount } = getManagedLists(allLists);
  const managedRules = getManagedRules(allRules);

  const availableSlots = MAX_TOTAL_LISTS - unmanagedCount - reservedListSlots;
  console.log(
    `Capacity check: need ${chunks.length} list(s); available ${availableSlots} (max ${MAX_TOTAL_LISTS} - ${unmanagedCount} unmanaged - ${reservedListSlots} reserved).`,
  );

  if (chunks.length > availableSlots) {
    throw new Error(
      `OISD small requires ${chunks.length} lists (${domains.length} domains), exceeding available capacity of ${availableSlots} lists ` +
        `(account limit: ${MAX_TOTAL_LISTS}, existing unmanaged lists: ${unmanagedCount}, reserved slots: ${reservedListSlots}). Aborting.`,
    );
  }

  let listsCreated = 0;
  let listsUpdated = 0;
  let listsSkipped = 0;

  // Step 1: Update existing managed lists in place and create any additional lists needed
  const activeListIds = await runWithConcurrency(chunks, CONCURRENCY, async (chunk, index) => {
    const name = `${LIST_NAME_PREFIX}${String(index + 1).padStart(3, '0')}`;
    const description = `${MANAGED_TAG} | sha256:${hashDomains(chunk)}`;
    const existing = managedLists[index];

    if (existing) {
      if (existing.name === name && existing.description === description && existing.count === chunk.length) {
        listsSkipped++;
        return existing.id;
      }

      if (dryRun) {
        console.log(`[dry-run] Would update list ${name} (${existing.id}) with ${chunk.length} domains`);
        listsUpdated++;
        return existing.id;
      }

      await client.zeroTrust.gateway.lists.update(existing.id, {
        account_id: accountId,
        name,
        description,
        items: chunk.map((value) => ({ value })),
      });
      listsUpdated++;
      return existing.id;
    }

    if (dryRun) {
      const placeholderId = `00000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`;
      console.log(`[dry-run] Would create list ${name} with ${chunk.length} domains`);
      listsCreated++;
      return placeholderId;
    }

    const created = await client.zeroTrust.gateway.lists.create({
      account_id: accountId,
      name,
      type: 'DOMAIN',
      description,
      items: chunk.map((value) => ({ value })),
    });
    if (!created.id) {
      throw new Error(`Cloudflare API did not return an ID for list ${name}`);
    }
    listsCreated++;
    return created.id;
  });

  // Step 2: Create or update the single DNS Block rule referencing all activeListIds
  const ruleDescription = `${MANAGED_TAG} | ${OISD_URL}`;
  const traffic = activeListIds.map((id) => `any(dns.domains[*] in $${id})`).join(' or ');
  const existingRule = managedRules[0];
  let ruleStatus: 'created' | 'updated' | 'skipped' = 'skipped';

  if (existingRule) {
    const isSame =
      existingRule.name === RULE_NAME &&
      existingRule.description === ruleDescription &&
      existingRule.action === 'block' &&
      existingRule.enabled === true &&
      existingRule.filters.length === 1 &&
      existingRule.filters[0] === 'dns' &&
      normalizeExpression(existingRule.traffic) === normalizeExpression(traffic);

    if (!isSame) {
      if (dryRun) {
        console.log(
          `[dry-run] Would update rule ${RULE_NAME} (${existingRule.id}) referencing ${activeListIds.length} lists`,
        );
      } else {
        await client.zeroTrust.gateway.rules.update(existingRule.id, {
          account_id: accountId,
          name: RULE_NAME,
          description: ruleDescription,
          action: 'block',
          enabled: true,
          filters: ['dns'],
          traffic,
          precedence: existingRule.precedence,
        });
      }
      ruleStatus = 'updated';
    }
  } else {
    if (dryRun) {
      console.log(`[dry-run] Would create rule ${RULE_NAME} referencing ${activeListIds.length} lists`);
    } else {
      await client.zeroTrust.gateway.rules.create({
        account_id: accountId,
        name: RULE_NAME,
        description: ruleDescription,
        action: 'block',
        enabled: true,
        filters: ['dns'],
        traffic,
      });
    }
    ruleStatus = 'created';
  }

  // Step 3: Delete any duplicate managed rules before deleting surplus lists
  const surplusRules = managedRules.slice(1);
  if (dryRun) {
    for (const rule of surplusRules) {
      console.log(`[dry-run] Would delete duplicate rule: ${rule.name} (${rule.id})`);
    }
  } else {
    await runWithConcurrency(surplusRules, CONCURRENCY, async (rule) => {
      await client.zeroTrust.gateway.rules.delete(rule.id, {
        account_id: accountId,
      });
    });
  }

  // Step 4: Delete any surplus managed lists (now unreferenced by rules)
  const surplusLists = managedLists.slice(chunks.length);
  if (dryRun) {
    for (const list of surplusLists) {
      console.log(`[dry-run] Would delete surplus list: ${list.name} (${list.id})`);
    }
  } else {
    await runWithConcurrency(surplusLists, CONCURRENCY, async (list) => {
      await client.zeroTrust.gateway.lists.delete(list.id, {
        account_id: accountId,
      });
    });
  }

  console.log(
    `Sync complete${dryRun ? ' (dry-run)' : ''}: ` +
      `lists [created=${listsCreated}, updated=${listsUpdated}, skipped=${listsSkipped}, deleted=${surplusLists.length}], ` +
      `rule [${ruleStatus}${surplusRules.length > 0 ? `, duplicates_deleted=${surplusRules.length}` : ''}].`,
  );
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const { values } = parseArgs({
    options: {
      delete: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const accountId = getRequiredEnv('CLOUDFLARE_ACCOUNT_ID');
  const apiToken = getRequiredEnv('CLOUDFLARE_API_TOKEN');

  const client = new Cloudflare({
    apiToken,
    maxRetries: 5,
  });

  if (values.delete) {
    await deleteManagedResources(client, accountId, values['dry-run']);
  } else {
    await syncOisd(client, accountId, values['dry-run']);
  }

  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`Done in ${seconds}s.`);
}

await main();
