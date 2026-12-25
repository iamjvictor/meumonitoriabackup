import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DOCUMENT_UPLOAD_MAX_BYTES } from '../config/document-upload-limits.js';

const execFileAsync = promisify(execFile);

// Keep a margin below the Storage limit instead of targeting the exact boundary.
export const STORAGE_FILE_LIMIT_BYTES = DOCUMENT_UPLOAD_MAX_BYTES;
const COMPRESSION_TARGET_BYTES = 49_000_000;

type CompressionProfile = {
  name: 'ebook' | 'screen' | 'printer';
  pdfSettings: '/ebook' | '/screen' | '/printer';
  dpi: number;
};

const compressionProfiles: CompressionProfile[] = [
  { name: 'ebook', pdfSettings: '/ebook', dpi: 150 },
  { name: 'screen', pdfSettings: '/screen', dpi: 72 },
  { name: 'printer', pdfSettings: '/printer', dpi: 300 },
];

export type CompressedPdf = {
  buffer: Buffer;
  originalSizeBytes: number;
  finalSizeBytes: number;
  compressed: boolean;
  profile: CompressionProfile['name'] | null;
  localDiagnosticPath: string | null;
};

export async function compressPdfForStorage(input: {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
  diagnosticFileName?: string;
  targetBytes?: number;
  saveDiagnostic?: boolean;
}): Promise<CompressedPdf> {
  const originalSizeBytes = input.buffer.length;
  const targetBytes = input.targetBytes ?? COMPRESSION_TARGET_BYTES;
  if (originalSizeBytes <= targetBytes) {
    return {
      buffer: input.buffer,
      originalSizeBytes,
      finalSizeBytes: originalSizeBytes,
      compressed: false,
      profile: null,
      localDiagnosticPath: null,
    };
  }

  const isPdf = input.mimeType === 'application/pdf' || /\.pdf$/i.test(input.originalName);
  if (!isPdf) {
    throw new Error(`Arquivo excede o limite de ${COMPRESSION_TARGET_BYTES} bytes e nao e um PDF compactavel.`);
  }

  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'meumonitor-pdf-'));
  const inputPath = join(temporaryDirectory, basename(input.originalName).replace(/[^a-zA-Z0-9._-]/g, '_'));
  const outputPath = join(temporaryDirectory, 'compressed-output.pdf');

  try {
    await writeFile(inputPath, input.buffer);

    for (const profile of compressionProfiles) {
      try {
        await execFileAsync('gs', [
          '-q',
          '-dSAFER',
          '-dBATCH',
          '-dNOPAUSE',
          '-sDEVICE=pdfwrite',
          '-dCompatibilityLevel=1.4',
          `-dPDFSETTINGS=${profile.pdfSettings}`,
          '-dAutoRotatePages=/None',
          `-dDownsampleColorImages=true`,
          `-dColorImageResolution=${profile.dpi}`,
          `-dDownsampleGrayImages=true`,
          `-dGrayImageResolution=${profile.dpi}`,
          `-dDownsampleMonoImages=true`,
          `-dMonoImageResolution=${Math.max(profile.dpi, 300)}`,
          `-sOutputFile=${outputPath}`,
          inputPath,
        ], { maxBuffer: 1024 * 1024, timeout: 120_000 });

        const compressedBuffer = await readFile(outputPath);
        if (compressedBuffer.length <= targetBytes && compressedBuffer.subarray(0, 5).toString() === '%PDF-') {
          const localDiagnosticPath = input.saveDiagnostic === false ? null : await saveDiagnosticCopy(
            compressedBuffer,
            input.diagnosticFileName ?? `compressed-${Date.now()}.pdf`,
          );
          return {
            buffer: compressedBuffer,
            originalSizeBytes,
            finalSizeBytes: compressedBuffer.length,
            compressed: true,
            profile: profile.name,
            localDiagnosticPath,
          };
        }
      } catch {
        // Try the next profile. The original upload is never modified.
      }
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }

  throw new Error(
    `Nao foi possivel compactar ${input.originalName} para menos de ${targetBytes} bytes.`,
  );
}

async function saveDiagnosticCopy(buffer: Buffer, fileName: string) {
  const diagnosticDirectory = fileURLToPath(new URL('../../../compressed-files/', import.meta.url));
  const safeFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const diagnosticPath = join(diagnosticDirectory, safeFileName);
  try {
    await mkdir(diagnosticDirectory, { recursive: true });
    await writeFile(diagnosticPath, buffer);
    return diagnosticPath;
  } catch (error) {
    console.warn('Falha ao salvar copia comprimida para diagnostico', {
      event: 'monitor.document_compressed_copy_failed',
      diagnosticPath,
      error,
    });
    return null;
  }
}

export type FileCompressionResult = { ok: true; profile: CompressionProfile['name']; finalSizeBytes: number } | { ok: false };
export type GhostscriptRunner = (args: string[]) => Promise<void>;

function ghostscriptArgs(profile: CompressionProfile, inputPath: string, outputPath: string) {
  return [
    '-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.4', `-dPDFSETTINGS=${profile.pdfSettings}`,
    '-dAutoRotatePages=/None', '-dDownsampleColorImages=true', `-dColorImageResolution=${profile.dpi}`, '-dDownsampleGrayImages=true',
    `-dGrayImageResolution=${profile.dpi}`, '-dDownsampleMonoImages=true', `-dMonoImageResolution=${Math.max(profile.dpi, 300)}`,
    `-sOutputFile=${outputPath}`, inputPath,
  ];
}

/**
 * Comprime de arquivo para arquivo, sem carregar o PDF na memória do Node (livros de 100+ MB).
 * Tenta os perfis em ordem de qualidade e para no primeiro que fica abaixo do alvo. O original nunca é alterado.
 * Timeout longo (livros grandes); falha de um perfil passa para o próximo.
 */
export async function compressPdfFile(input: { inputPath: string; outputPath: string; targetBytes?: number; timeoutMs?: number; run?: GhostscriptRunner }): Promise<FileCompressionResult> {
  const targetBytes = input.targetBytes ?? COMPRESSION_TARGET_BYTES;
  const run: GhostscriptRunner = input.run ?? (async (args) => { await execFileAsync('gs', args, { maxBuffer: 1024 * 1024, timeout: input.timeoutMs ?? 600_000 }); });
  const { open, stat } = await import('node:fs/promises');
  for (const profile of compressionProfiles) {
    try {
      await run(ghostscriptArgs(profile, input.inputPath, input.outputPath));
      const { size } = await stat(input.outputPath);
      const handle = await open(input.outputPath, 'r');
      const head = Buffer.alloc(5);
      try { await handle.read(head, 0, 5, 0); } finally { await handle.close(); }
      if (size > 0 && size <= targetBytes && head.toString('latin1') === '%PDF-') return { ok: true, profile: profile.name, finalSizeBytes: size };
    } catch { /* próximo perfil */ }
  }
  return { ok: false };
}
