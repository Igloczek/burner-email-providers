import dns from "node:dns/promises";
import { readFile, writeFile } from "node:fs/promises";

const emailsPath = new URL("../emails.txt", import.meta.url).pathname;

const resolver = new dns.Resolver({ timeout: 5000, tries: 3 });
resolver.setServers(["1.1.1.1", "8.8.8.8"]);

// Codes meaning "DNS answered, and there is no record of this type". Bun
// reports a missing record type as ENOTFOUND (Node uses ENODATA), so ENOTFOUND
// on one record type says nothing about the domain's other records. Any other
// error (timeout, SERVFAIL, refused, rate limiting) is inconclusive, and an
// inconclusive lookup must never get a domain removed from the list.
const NO_RECORDS = new Set(["ENOTFOUND", "ENODATA"]);

async function hasRecords(fn: () => Promise<unknown[]>): Promise<boolean> {
  try {
    return (await fn()).length > 0;
  } catch (err: any) {
    return !NO_RECORDS.has(err?.code);
  }
}

/**
 * Check if a domain can receive email, per RFC 5321: it has MX records, or
 * failing that A/AAAA records (implicit MX). A domain is only dead when DNS
 * definitively answers "no records" for all three.
 */
async function checkDomain(domain: string): Promise<boolean> {
  return (
    (await hasRecords(() => resolver.resolveMx(domain))) ||
    (await hasRecords(() => resolver.resolve4(domain))) ||
    (await hasRecords(() => resolver.resolve6(domain)))
  );
}

/** Run `fn` over `items` with at most `concurrency` calls in flight. */
async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const fileContent = await readFile(emailsPath, "utf8");
  const rawDomains = fileContent
    .split("\n")
    .map((d) => d.trim())
    .filter(Boolean);

  console.log("Fetching upstream domains from wesbos...");
  const upstreamRes = await fetch(
    "https://raw.githubusercontent.com/wesbos/burner-email-providers/master/emails.txt",
  );
  if (!upstreamRes.ok) {
    throw new Error(`Upstream fetch failed: HTTP ${upstreamRes.status}`);
  }
  const upstreamText = await upstreamRes.text();
  const upstreamDomains = new Set(
    upstreamText
      .split("\n")
      .map((d) => d.trim())
      .filter(Boolean),
  );
  console.log(`Loaded ${upstreamDomains.size} upstream domains.`);

  // Deduplicate, filter out upstream domains, and sort
  const domains = Array.from(new Set(rawDomains))
    .filter((domain) => !upstreamDomains.has(domain))
    .sort();
  console.log(`Loaded ${domains.length} unique domains to check.`);

  // First pass: moderate concurrency so public resolvers don't rate-limit us.
  let processed = 0;
  let dead = 0;
  const firstPass = await mapPool(domains, 10, async (domain) => {
    const alive = await checkDomain(domain);
    if (!alive) dead++;
    processed++;
    process.stdout.write(
      `\r  Checking domains... ${processed}/${domains.length} (❌ ${dead} dead)`,
    );
    return alive;
  });
  console.log("");

  // Second pass: re-check every "dead" domain one at a time, so a domain is
  // only removed when two independent lookups agree it is gone.
  const suspects = domains.filter((_, i) => !firstPass[i]);
  console.log(`Re-checking ${suspects.length} dead domains...`);
  const confirmedDead = new Set<string>();
  for (const domain of suspects) {
    if (!(await checkDomain(domain))) confirmedDead.add(domain);
  }
  const aliveDomains = domains.filter((d) => !confirmedDead.has(d));
  console.log("");

  // Final sort to be absolutely sure
  aliveDomains.sort();

  await writeFile(emailsPath, aliveDomains.join("\n") + "\n");
  console.log(`\n================================`);
  console.log(
    `Done! Kept ${aliveDomains.length} alive domains. Saved to emails.txt.`,
  );
  console.log(`Removed ${confirmedDead.size} dead domains.`);
  for (const domain of [...confirmedDead].sort()) console.log(`  - ${domain}`);
  console.log(`================================`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
