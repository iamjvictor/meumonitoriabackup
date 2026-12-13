/**
 * Relatório de uso e custo estimado do R2 (videoaulas). Somente leitura.
 *
 *   CLOUDFLARE_API_TOKEN=... R2_ACCOUNT_ID=... node --import tsx src/scripts/video-r2/r2-usage-report.ts \
 *     [--buckets meumonitoria-prod-videoaulas,meumonitoria-hml-videoaulas] [--days 30]
 *
 * Armazenamento vem da API REST do R2 (/r2/buckets/:bucket/usage). Operações (Classe A/B) vêm da GraphQL Analytics;
 * se o token não tiver "Account Analytics: Read", o relatório sai só com armazenamento e avisa.
 * Preços (dez/2026, https://developers.cloudflare.com/r2/pricing/): armazenamento US$ 0,015/GB-mês após 10 GB;
 * Classe A US$ 4,50/milhão após 1 M; Classe B US$ 0,36/milhão após 10 M; saída (egress) grátis.
 */
export const R2_PRICING = {
  storagePerGbMonth: 0.015, freeStorageGb: 10,
  classAPerMillion: 4.5, freeClassA: 1_000_000,
  classBPerMillion: 0.36, freeClassB: 10_000_000,
} as const;

// Classificação oficial das operações (Classe A = escrita/listagem; Classe B = leitura).
const CLASS_A = new Set(['ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload', 'CreateMultipartUpload',
  'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts', 'PutBucketEncryption', 'PutBucketCors', 'PutBucketLifecycleConfiguration']);
const CLASS_B = new Set(['HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors', 'GetBucketLifecycleConfiguration']);

export type R2Usage = { storageBytes: number; objectCount: number; classA: number | null; classB: number | null; egressBytes: number | null };

export function estimateMonthlyCostUsd(usage: Pick<R2Usage, 'storageBytes' | 'classA' | 'classB'>) {
  const gb = usage.storageBytes / 1e9;
  const storage = Math.max(0, gb - R2_PRICING.freeStorageGb) * R2_PRICING.storagePerGbMonth;
  const classA = Math.max(0, (usage.classA ?? 0) - R2_PRICING.freeClassA) / 1e6 * R2_PRICING.classAPerMillion;
  const classB = Math.max(0, (usage.classB ?? 0) - R2_PRICING.freeClassB) / 1e6 * R2_PRICING.classBPerMillion;
  return { storage, classA, classB, egress: 0, total: storage + classA + classB };
}

export function classifyOperations(groups: Array<{ dimensions: { actionType: string }; sum: { requests: number; responseObjectSize?: number } }>) {
  let classA = 0; let classB = 0; let egressBytes = 0;
  for (const group of groups) {
    if (CLASS_A.has(group.dimensions.actionType)) classA += group.sum.requests;
    else if (CLASS_B.has(group.dimensions.actionType)) classB += group.sum.requests;
    if (group.dimensions.actionType === 'GetObject') egressBytes += group.sum.responseObjectSize ?? 0;
  }
  return { classA, classB, egressBytes };
}

type Fetcher = typeof fetch;

async function storageUsage(fetcher: Fetcher, token: string, account: string, bucket: string) {
  const response = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${encodeURIComponent(bucket)}/usage`, { headers: { authorization: `Bearer ${token}` } });
  const body = await response.json() as { success: boolean; result?: { payloadSize: string; metadataSize: string; objectCount: string } };
  if (!response.ok || !body.success || !body.result) throw new Error(`R2_USAGE_FAILED:${response.status}`);
  return { storageBytes: Number(body.result.payloadSize) + Number(body.result.metadataSize), objectCount: Number(body.result.objectCount) };
}

async function operations(fetcher: Fetcher, token: string, account: string, bucket: string, since: Date, until: Date) {
  const query = `query($a:String!,$b:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){r2OperationsAdaptiveGroups(limit:1000,filter:{bucketName:$b,datetime_geq:$s,datetime_leq:$e}){sum{requests responseObjectSize} dimensions{actionType}}}}}`;
  const response = await fetcher('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables: { a: account, b: bucket, s: since.toISOString(), e: until.toISOString() } }),
  });
  const body = await response.json() as { data?: { viewer: { accounts: Array<{ r2OperationsAdaptiveGroups: Parameters<typeof classifyOperations>[0] }> } }; errors?: Array<{ message: string }> | null };
  if (body.errors?.length || !body.data) return null;
  return classifyOperations(body.data.viewer.accounts[0]?.r2OperationsAdaptiveGroups ?? []);
}

export async function r2UsageReport(input: { token: string; account: string; buckets: string[]; days: number; now?: Date; fetcher?: Fetcher }) {
  const fetcher = input.fetcher ?? fetch;
  const until = input.now ?? new Date();
  const since = new Date(until.getTime() - input.days * 86_400_000);
  const buckets = [];
  for (const bucket of input.buckets) {
    const storage = await storageUsage(fetcher, input.token, input.account, bucket);
    const ops = await operations(fetcher, input.token, input.account, bucket, since, until);
    const usage: R2Usage = { ...storage, classA: ops?.classA ?? null, classB: ops?.classB ?? null, egressBytes: ops?.egressBytes ?? null };
    buckets.push({ bucket, ...usage, storageGb: Number((usage.storageBytes / 1e9).toFixed(3)), egressGb: usage.egressBytes === null ? null : Number((usage.egressBytes / 1e9).toFixed(3)) });
  }
  const totals = buckets.reduce((acc, item) => ({
    storageBytes: acc.storageBytes + item.storageBytes,
    classA: item.classA === null || acc.classA === null ? null : acc.classA + item.classA,
    classB: item.classB === null || acc.classB === null ? null : acc.classB + item.classB,
  }), { storageBytes: 0, classA: 0 as number | null, classB: 0 as number | null });
  return {
    period: { since: since.toISOString(), until: until.toISOString(), days: input.days },
    buckets,
    // O free tier é por conta; o custo é estimado sobre a soma dos buckets, projetado para 30 dias.
    estimatedMonthlyCostUsd: estimateMonthlyCostUsd({
      storageBytes: totals.storageBytes,
      classA: totals.classA === null ? null : totals.classA * 30 / input.days,
      classB: totals.classB === null ? null : totals.classB * 30 / input.days,
    }),
    warnings: totals.classA === null ? ['Operações indisponíveis: dê ao token a permissão "Account Analytics: Read" para ver Classe A/B e egress.'] : [],
  };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const account = process.env.R2_ACCOUNT_ID?.trim();
  if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN e R2_ACCOUNT_ID obrigatórios');
  const buckets = (arg('--buckets') ?? 'meumonitoria-prod-videoaulas,meumonitoria-hml-videoaulas').split(',').map((item) => item.trim()).filter(Boolean);
  const days = Number(arg('--days') ?? 30);
  if (!Number.isInteger(days) || days < 1 || days > 31) throw new Error('--days entre 1 e 31');
  console.log(JSON.stringify(await r2UsageReport({ token, account, buckets, days }), null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
