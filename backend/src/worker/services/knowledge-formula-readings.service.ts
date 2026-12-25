import katex from 'katex';
import { createHash } from 'node:crypto';
import type { KnowledgeLayoutPage } from './knowledge-document.assembler.js';
import { ocrReviewKey, type OcrReviewFlag, type OcrReviewKey } from './knowledge-ocr-confidence.service.js';

const SCHEMA_VERSION = 'formula-readings-v1';
export const FORMULA_IMAGE_PATH = /^formulas\/f-[a-f0-9]{32}(?:-\d+)?\.png$/;

/**
 * Leituras de fórmulas feitas pelo modelo de visão no parser (formula_stage = openrouter-v1).
 * Fórmula sem duas leituras iguais, com símbolo ilegível ou que não abre no KaTeX vira pendência de revisão:
 * só o trecho dela fica fora do RAG. A imagem original de cada fórmula permanece no pacote do lote.
 * Fórmula sem leitura continua com texto vazio e segue bloqueada pela recuperação de conteúdo.
 */
export function applyFormulaReadings(input: {
  readings: unknown;
  runFormulaStage: string | null | undefined;
  pages: KnowledgeLayoutPage[];
  files: Map<string, Buffer>;
  batchKey: string;
}): Map<OcrReviewKey, OcrReviewFlag> {
  const flags = new Map<OcrReviewKey, OcrReviewFlag>();
  if (input.runFormulaStage !== undefined && (input.runFormulaStage === 'openrouter-v1') !== (input.readings !== undefined)) {
    throw new Error('Leituras de fórmulas do lote não correspondem ao perfil da execução.');
  }
  const images = new Set([...input.files.keys()].filter((path) => path.startsWith('formulas/')));
  if (input.readings === undefined) {
    if (images.size) throw new Error('Pacote contém imagens de fórmulas sem o registro das leituras.');
    return flags;
  }
  const readings = input.readings as { schemaVersion?: unknown; items?: unknown };
  if (readings?.schemaVersion !== SCHEMA_VERSION || !Array.isArray(readings.items)) {
    throw new Error('Registro das leituras de fórmulas inválido.');
  }
  for (const item of readings.items as Array<Record<string, unknown>>) {
    const { pageNumber, externalIndex, imagePath, status, reviewReason } = item;
    const element = input.pages.find((page) => page.pageNumber === pageNumber)?.elements
      .find((candidate) => candidate.externalIndex === externalIndex);
    const text = element?.text?.trim() ?? '';
    if (!element || element.type.toUpperCase() !== 'FORMULA' || !['READ', 'UNREAD'].includes(String(status)) || (status === 'READ') !== Boolean(text)) {
      throw new Error(`Leitura de fórmula não corresponde ao layout da página ${String(pageNumber)}.`);
    }
    if (typeof imagePath === 'string' ? !images.delete(imagePath) : status === 'READ') {
      throw new Error(`Fórmula da página ${String(pageNumber)} sem a imagem original.`);
    }
    if (status === 'UNREAD' || (!reviewReason && opensInKatex(text))) continue;
    flags.set(ocrReviewKey(input.batchKey, Number(pageNumber), element.externalIndex), {
      code: reviewReason ? 'FORMULA_READING_UNCERTAIN' : 'FORMULA_NOT_RENDERABLE',
      batchKey: input.batchKey, pageNumber: Number(pageNumber), externalIndex: element.externalIndex, elementType: 'FORMULA',
      // A tabela de pendências exige um score; aqui a decisão é binária: 0 = não confirmada.
      minConfidence: 0, reviewThreshold: 1, lineRefs: [],
      textSha256: createHash('sha256').update(element.text!, 'utf8').digest('hex'),
    });
  }
  if (images.size) throw new Error('Pacote contém imagem de fórmula sem leitura correspondente.');
  return flags;
}

function opensInKatex(latex: string) {
  try {
    katex.renderToString(latex, { displayMode: true, throwOnError: true, strict: false });
    return true;
  } catch {
    return false;
  }
}
