"""Versioned, validated settings for bounded knowledge-book conversion."""
from __future__ import annotations

from dataclasses import asdict, dataclass
import hashlib
import json
import math
import os


@dataclass(frozen=True, slots=True)
class KnowledgeProfile:
    # v2: line orientation is verified by reading both ways (line_orientation.py), so v1 checkpoints are not reusable.
    version: str = "knowledge-v2"
    do_ocr: bool = True
    do_formula_enrichment: bool = True
    do_table_structure: bool = True
    ocr_scale: float = 3.0
    images_scale: float = 1.0
    num_threads: int = 4
    batch_pages: int = 10
    document_timeout_seconds: float = 540.0
    batch_timeout_seconds: float = 600.0
    ocr_confidence_policy: str | None = None
    ocr_review_threshold: float = 0.85
    # "deferred-v1": the batch skips the formula model and records each unread formula for a later stage.
    # "openrouter-v1": same, then reads them right away with the remote vision model (see remote_formulas.py).
    formula_stage: str | None = None

    def __post_init__(self) -> None:
        for name in ("ocr_scale", "images_scale", "document_timeout_seconds", "batch_timeout_seconds", "ocr_review_threshold"):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise ValueError(f"{name} precisa ser número")
            object.__setattr__(self, name, float(value))
        if not isinstance(self.version, str) or not self.version.strip():
            raise ValueError("Perfil precisa de versão")
        if any(not isinstance(value, bool) for value in (self.do_ocr, self.do_formula_enrichment, self.do_table_structure)):
            raise ValueError("Flags do perfil precisam ser booleanas")
        if not isinstance(self.batch_pages, int) or isinstance(self.batch_pages, bool) or not 1 <= self.batch_pages <= 20:
            raise ValueError("Perfil precisa de versão e batch_pages entre 1 e 20")
        if not isinstance(self.num_threads, int) or isinstance(self.num_threads, bool) or not 1 <= self.num_threads <= 64:
            raise ValueError("num_threads precisa estar entre 1 e 64")
        if any(not math.isfinite(value) or value <= 0 or value > 8 for value in (self.ocr_scale, self.images_scale)):
            raise ValueError("Escalas precisam ser maiores que zero e no máximo 8")
        if any(not math.isfinite(value) or value <= 0 or value > 7200 for value in (self.document_timeout_seconds, self.batch_timeout_seconds)) or self.batch_timeout_seconds <= self.document_timeout_seconds:
            raise ValueError("Timeout externo deve exceder document_timeout")
        if self.ocr_confidence_policy not in (None, "required-v1"):
            raise ValueError("ocr_confidence_policy deve ser required-v1 ou ausente")
        if not math.isfinite(self.ocr_review_threshold) or not 0 <= self.ocr_review_threshold <= 1:
            raise ValueError("ocr_review_threshold deve estar entre 0 e 1")
        if self.formula_stage not in (None, "deferred-v1", "openrouter-v1"):
            raise ValueError("formula_stage deve ser deferred-v1, openrouter-v1 ou ausente")
        if self.formula_stage and not self.do_formula_enrichment:
            raise ValueError("formula_stage exige do_formula_enrichment ativo: as fórmulas são adiadas, não descartadas")

    @classmethod
    def from_env(cls) -> "KnowledgeProfile":
        def env_bool(name: str, default: str) -> bool:
            value = os.getenv(name, default).lower()
            if value not in {"true", "false"}:
                raise ValueError(f"{name} precisa ser true ou false")
            return value == "true"

        return cls(
            version=os.getenv("KNOWLEDGE_PROFILE_VERSION", "knowledge-v2"),
            do_ocr=env_bool("KNOWLEDGE_DO_OCR", "true"),
            do_formula_enrichment=env_bool("KNOWLEDGE_FORMULA_ENRICHMENT", "true"),
            do_table_structure=env_bool("KNOWLEDGE_TABLE_STRUCTURE", "true"),
            ocr_scale=float(os.getenv("KNOWLEDGE_OCR_SCALE", "3.0")),
            images_scale=float(os.getenv("KNOWLEDGE_IMAGES_SCALE", "1.0")),
            num_threads=int(os.getenv("KNOWLEDGE_NUM_THREADS", "4")),
            batch_pages=int(os.getenv("KNOWLEDGE_BATCH_PAGES", "10")),
            document_timeout_seconds=float(os.getenv("KNOWLEDGE_DOC_TIMEOUT_SECONDS", "540")),
            batch_timeout_seconds=float(os.getenv("KNOWLEDGE_BATCH_TIMEOUT_SECONDS", "600")),
            ocr_confidence_policy=os.getenv("KNOWLEDGE_OCR_CONFIDENCE_POLICY", "").strip() or None,
            ocr_review_threshold=float(os.getenv("KNOWLEDGE_OCR_REVIEW_THRESHOLD", "0.85")),
            formula_stage=os.getenv("KNOWLEDGE_FORMULA_STAGE", "").strip() or None,
        )

    def digest(self) -> str:
        effective = asdict(self)
        # The external watchdog is an operational ceiling, not a conversion
        # setting; changing it must not invalidate an already verified batch.
        effective.pop("batch_timeout_seconds")
        # Preserve the legacy digest while the opt-in policy is disabled. Once
        # enabled, policy and threshold invalidate prior checkpoints.
        if self.ocr_confidence_policy is None:
            effective.pop("ocr_confidence_policy")
            effective.pop("ocr_review_threshold")
        if self.formula_stage is None:
            effective.pop("formula_stage")
        return hashlib.sha256(json.dumps(effective, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def build_pipeline_options(profile: KnowledgeProfile, *, full_page_ocr: bool = False):
    """`full_page_ocr` is the single retry for pages without text; it is not part of the profile digest."""
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.datamodel.accelerator_options import AcceleratorOptions

    options = PdfPipelineOptions(
        do_ocr=profile.do_ocr,
        force_backend_text=not profile.do_ocr,
        do_formula_enrichment=profile.do_formula_enrichment and profile.formula_stage is None,
        do_table_structure=profile.do_table_structure,
        generate_picture_images=True,
        images_scale=profile.images_scale,
        document_timeout=profile.document_timeout_seconds,
        generate_parsed_pages=profile.ocr_confidence_policy == "required-v1",
        accelerator_options=AcceleratorOptions(num_threads=profile.num_threads),
    )
    options.ocr_options.scale = profile.ocr_scale
    if full_page_ocr:
        from docling.datamodel.pipeline_options import OcrMode
        options.ocr_options.mode = OcrMode.FULL_PAGE
        # The retry only looks for text; the formula model would double the memory for nothing.
        options.do_formula_enrichment = False
    return options
