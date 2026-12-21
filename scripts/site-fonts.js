import { createHash } from 'node:crypto';

// Same variable Latin subsets as ScummWEB's next/font output. Pin the bytes,
// not just the provider URLs. No visitor requests are sent to Google.
const faces = [
  ['inter-variable.woff2', 'inter/v21/UcC73FwrK3iLTeHuS_nVMrMxCp50SjIa1ZL7W0Q5nw.woff2',
    'b7d69bafd0704aab5f420a560e89d7d1d9794670d298c0f9c643313cc15fbe38'],
  ['space-grotesk.woff2', 'spacegrotesk/v22/V8mDoQDjQSkFtoMM3T6r8E7mPbF4C_k3HqU.woff2',
    'a0d054c4af557de20afd6ca59f47ab353bcaec49c63ff04b6c9d39d0f8910557'],
  ['space-grotesk-ext.woff2', 'spacegrotesk/v22/V8mDoQDjQSkFtoMM3T6r8E7mPb94C_k3HqUtEw.woff2',
    '054c266fbb441ee059365dba0885d206f67ca05b375de869b88e02ebfccc9b9d'],
];

export async function siteFonts(request = fetch) {
  return new Map(await Promise.all(faces.map(async ([name, path, digest]) => {
    const response = await request('https://fonts.gstatic.com/s/' + path,
      { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Failed to retrieve ' + name + ' (HTTP ' + response.status + ')');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Unexpected font bytes for ' + name);
    return ['/fonts/' + name, bytes];
  })));
}
