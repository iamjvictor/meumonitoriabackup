import { spawn, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { hasPlausibleSignature, type DocumentFormat } from './document-formats.js';

export type ConversionErrorCode = 'DOCUMENT_CONVERSION_INVALID_FILE' | 'DOCUMENT_CONVERSION_PASSWORD' | 'DOCUMENT_CONVERSION_TIMEOUT' | 'DOCUMENT_CONVERSION_FAILED';
export class DocumentConversionError extends Error {
  constructor(readonly code: ConversionErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'DocumentConversionError';
  }
}

export type CommandRunner = (binary: string, args: string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<void>;

/** Usuário criado em Dockerfile.cloudrun só para o conversor. */
const CONVERTER_UID = '10901';
let sandboxPrefix: string[] | undefined;
/**
 * No contêiner a API é root. O conversor perde o root (não lê a memória nem o ambiente da API), perde a rede (não alcança
 * o servidor de credenciais da nuvem) e ganha teto de memória e de processos. Fora do contêiner roda direto.
 */
function sandbox(): string[] {
  if (sandboxPrefix) return sandboxPrefix;
  if (process.platform !== 'linux' || process.getuid?.() !== 0) return (sandboxPrefix = []);
  const drop = ['setpriv', `--reuid=${CONVERTER_UID}`, `--regid=${CONVERTER_UID}`, '--clear-groups', '--no-new-privs', 'prlimit', '--as=3221225472', '--nproc=256', '--fsize=1073741824'];
  // Com processos próprios, o fim do conversor derruba tudo o que ele abriu, mesmo em outra sessão.
  const contained = ['unshare', '--net', '--pid', '--fork', '--kill-child', '--', ...drop];
  const isolated = ['unshare', '--net', '--', ...drop];
  const works = (prefix: string[]) => spawnSync(prefix[0]!, [...prefix.slice(1), 'true'], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, timeout: 10_000 }).status === 0;
  if (works(contained)) return (sandboxPrefix = contained);
  if (works(isolated)) {
    console.warn('Conversor sem espaço de processos próprio', { event: 'monitor.document_converter_pid_not_isolated' });
    return (sandboxPrefix = isolated);
  }
  // No Cloud Run (K_SERVICE) a rede dá acesso às credenciais da nuvem: sem isolamento, não converte.
  if (!process.env.K_SERVICE && works(drop)) {
    console.warn('Conversor sem isolamento de rede neste ambiente', { event: 'monitor.document_converter_network_not_isolated' });
    return (sandboxPrefix = drop);
  }
  throw new Error('Conversor sem isolamento disponível neste contêiner.');
}

/** 126/127: programa ausente ou sem permissão; 137/143: SIGKILL/SIGTERM. Quebra do próprio conversor (134, 139) é do arquivo. */
const EXTERNAL_EXIT_CODES = new Set([126, 127, 137, 143]);

/**
 * O arquivo vem de fora: o conversor roda sem nenhuma variável do servidor (chaves, banco), em grupo próprio para que
 * o prazo derrube também os processos filhos do LibreOffice.
 */
export const runIsolated: CommandRunner = (binary, args, options) => new Promise((resolve, reject) => {
  const [command, ...rest] = [...sandbox(), binary, ...args];
  const child = spawn(command!, rest, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  let stderr = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* já terminou */ }
  }, options.timeoutMs);
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-1000); });
  child.once('error', (error) => { clearTimeout(timer); reject(error); });
  child.once('close', (code, signal) => {
    clearTimeout(timer);
    // O grupo não continua vivo depois da resposta; processo em outra sessão cai com o espaço de processos (ver sandbox).
    try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* grupo já terminou */ }
    if (timedOut) reject(new DocumentConversionError('DOCUMENT_CONVERSION_TIMEOUT'));
    else if (code === 0) resolve();
    // Morto de fora (memória do contêiner, troca de versão) ou programa ausente: não é defeito do arquivo.
    // O soffice é um script com processo filho: a morte do filho chega como código 128 + sinal.
    else if (signal === 'SIGKILL' || signal === 'SIGTERM' || EXTERNAL_EXIT_CODES.has(code ?? 0)) reject(new Error(`Conversor interrompido por ${signal ?? `código ${code}`}.`));
    else reject(new DocumentConversionError('DOCUMENT_CONVERSION_FAILED', `exit ${code} ${stderr.trim()}`));
  });
});

/** Sem macros, sem conteúdo ativo e sem buscar imagem ou vínculo externo citado dentro do arquivo. */
const LOCKED_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop></item>
</oor:items>`;

let queue: Promise<unknown> = Promise.resolve();
/** Uma conversão por vez: o LibreOffice usa centenas de MB e divide o contêiner com a API. */
function serialized<T>(action: () => Promise<T>): Promise<T> {
  const next = queue.then(action, action);
  queue = next.catch(() => undefined);
  return next;
}

export async function convertToPdf(input: { bytes: Uint8Array; format: DocumentFormat; run?: CommandRunner; timeoutMs?: number; env?: Record<string, string | undefined> }): Promise<Buffer> {
  const { format } = input;
  const bytes = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
  if (!hasPlausibleSignature(format, bytes)) throw new DocumentConversionError('DOCUMENT_CONVERSION_INVALID_FILE');
  if (format.engine === 'pdf') return bytes;
  if (format.engine === 'image') return imageToPdf(bytes);
  // DOCX/PPTX com senha são gravados num contêiner OLE com "EncryptedPackage" (UTF-16).
  if (bytes.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])) && bytes.includes(Buffer.from('EncryptedPackage', 'utf16le'))) {
    throw new DocumentConversionError('DOCUMENT_CONVERSION_PASSWORD');
  }
  return serialized(() => officeToPdf(bytes, format, input.run ?? runIsolated, input.timeoutMs ?? 240_000, input.env ?? process.env));
}

async function officeToPdf(bytes: Buffer, format: DocumentFormat, run: CommandRunner, timeoutMs: number, env: Record<string, string | undefined>): Promise<Buffer> {
  const directory = await sharedDirectory('mmia-convert-');
  try {
    const profile = join(directory, 'profile');
    const output = join(directory, 'out');
    await mkdir(join(profile, 'user'), { recursive: true });
    await mkdir(output);
    await writeFile(join(profile, 'user', 'registrymodifications.xcu'), LOCKED_PROFILE);
    const source = join(directory, `source.${format.extension}`);
    await writeFile(source, format.engine === 'text' ? toUtf8Text(bytes) : bytes);
    for (const path of [profile, join(profile, 'user'), output]) await chmod(path, 0o777);
    for (const path of [source, join(profile, 'user', 'registrymodifications.xcu')]) await chmod(path, 0o666);
    await run(env.SOFFICE_PATH?.trim() || 'soffice', [
      `-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--norestore', '--nolockcheck', '--nodefault', '--nofirststartwizard',
      ...(format.engine === 'text' ? ['--infilter=Text (encoded):UTF8,LF,Liberation Sans,pt-BR'] : []),
      '--convert-to', 'pdf', '--outdir', output, source,
    ], { cwd: directory, env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8' }, timeoutMs });
    // O LibreOffice sai com código 0 mesmo quando não consegue abrir o arquivo: só o PDF gerado prova a conversão.
    // Fecha a pasta para o conversor e confere que a saída ainda é a pasta criada aqui, não um atalho.
    await chmod(directory, 0o700);
    if (!(await lstat(output)).isDirectory()) throw new DocumentConversionError('DOCUMENT_CONVERSION_FAILED', 'saída não é pasta comum');
    const produced = (await readdir(output)).find((name) => name.endsWith('.pdf'));
    if (!produced) throw new DocumentConversionError('DOCUMENT_CONVERSION_INVALID_FILE');
    const handle = await openProduced(join(output, produced));
    const pdf = await handle.readFile().finally(() => handle.close());
    if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new DocumentConversionError('DOCUMENT_CONVERSION_FAILED');
    return pdf;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A pasta é gravável pelo conversor: só aceita arquivo comum, nunca um atalho para outro arquivo do servidor. */
export async function openProduced(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'ELOOP' ? new DocumentConversionError('DOCUMENT_CONVERSION_FAILED', 'saída não é arquivo comum') : error;
  });
  const info = await handle.stat();
  if (info.isFile() && info.nlink === 1) return handle;
  await handle.close();
  throw new DocumentConversionError('DOCUMENT_CONVERSION_FAILED', 'saída não é arquivo comum');
}

/** Pasta que o usuário do conversor consegue usar. O nome é aleatório e ela some ao fim. */
export async function sharedDirectory(prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  await chmod(directory, 0o777);
  return directory;
}

/** TXT do Windows costuma vir em Windows-1252; sem esta troca os acentos virariam símbolos. */
export function toUtf8Text(bytes: Buffer): Buffer {
  let text: string;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes);
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder('utf-16be').decode(bytes);
  else try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('windows-1252').decode(bytes); }
  return Buffer.from(`\ufeff${text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n')}`, 'utf8');
}

const PAGE_LONG_SIDE_POINTS = 842;
const MAX_IMAGE_PIXELS = 100_000_000;
/** Foto ou print: respeita a rotação do celular, limita a 3000 px e embute o JPEG numa página do tamanho de uma A4. */
async function imageToPdf(bytes: Buffer): Promise<Buffer> {
  let image: { data: Buffer; info: { width: number; height: number } };
  try {
    image = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).rotate().flatten({ background: '#ffffff' })
      .resize({ width: 3000, height: 3000, fit: 'inside', withoutEnlargement: true }).toColourspace('srgb').jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
  } catch (error) {
    throw new DocumentConversionError('DOCUMENT_CONVERSION_INVALID_FILE', error instanceof Error ? error.name : undefined);
  }
  return jpegPage(image.data, image.info.width, image.info.height);
}

function jpegPage(jpeg: Buffer, width: number, height: number): Buffer {
  const scale = PAGE_LONG_SIDE_POINTS / Math.max(width, height);
  const w = (width * scale).toFixed(2); const h = (height * scale).toFixed(2);
  const content = `q ${w} 0 0 ${h} 0 0 cm /I Do Q`;
  const objects: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /I 4 0 R >> >> /Contents 5 0 R >>`),
    Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`), jpeg, Buffer.from('\nendstream')]),
    Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`),
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n', 'latin1')];
  const offsets: number[] = [];
  let position = parts[0]!.length;
  objects.forEach((body, index) => {
    offsets.push(position);
    const part = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    parts.push(part); position += part.length;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${position}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/**
 * PDF "protegido" que abre sem senha (só com restrição de edição ou cópia) é comum em material de professor.
 * Reescreve sem a criptografia; se exigir senha para abrir, avisa. `--deterministic-id` mantém o mesmo hash a cada tentativa.
 */
export async function removePdfEncryption(inputPath: string, outputPath: string, deps: { run?: CommandRunner; env?: Record<string, string | undefined>; timeoutMs?: number } = {}): Promise<void> {
  const env = deps.env ?? process.env;
  try {
    await serialized(() => (deps.run ?? runIsolated)(env.QPDF_PATH?.trim() || 'qpdf', ['--decrypt', '--deterministic-id', '--warning-exit-0', inputPath, outputPath],
      { cwd: tmpdir(), env: { PATH: env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeoutMs: deps.timeoutMs ?? 120_000 }));
  } catch (error) {
    if (error instanceof DocumentConversionError && error.message.includes('invalid password')) throw new DocumentConversionError('DOCUMENT_CONVERSION_PASSWORD');
    throw error;
  }
}
