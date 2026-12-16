# Preços padrão fixos (16/12/2026)

Substitui a política de pisos brutos (`2026-12-12-pisos-brutos-precificacao.md`): o professor não define mais preço.

## Tabela (centavos) — única fonte: `backend/src/modules/payments/domain/standard-pricing.ts`
| Produto | Mensal (total / professor / plataforma) | Anual (total / professor / plataforma) | Parcela anual |
|---|---|---|---|
| Monitor (50/50) | 5990 / 2995 / 2995 | 57504 / 28752 / 28752 | 12x 4792 |
| Curso (70/30) | 8990 / 6293 / 2697 | 86304 / 60413 / 25891 | 12x 7192 |
| Combo | 14990 / 9293 / 5697 | 119880 / 74319 / 45561 | 12x 9990 |

## Regras
- Checkout, split no Asaas, lote patrocinado (parte da plataforma por vaga), vitrine pública e painel leem sempre da tabela. `monitors.price_cents` (mensal) e `video_courses.price_cents` (anual) são só espelho.
- Combo ligado/desligado por curso: `PATCH /video-courses/:id { comboEnabled }`; a coluna `combo_extra_annual_cents` guarda só a flag (não nulo = ligado) com o espelho 33576 (= 119880 − 86304).
- Cliente que envia `priceCents`, `annualPriceCents`, `comboExtraAnnualCents`, `comboExtraCents`, `teacherPercentage` ou `splitPercentage` em criação/edição de monitor ou curso recebe `400 PRICE_NOT_EDITABLE`.
- `GET /api/v1/pricing/standard` (público) devolve a tabela. `GET /pricing/quote` foi removida.
- Removidos: pisos (`PRICE_BELOW_PLATFORM_FLOOR`, `COMBO_MONITOR_PRICE_BELOW_FLOOR`), sugestões, `comboExtra*` no cálculo e as envs `PRICING_*` (podem ser retiradas dos ambientes; são ignoradas).
- Quem já assina/comprou mantém o valor contratado: a migração não toca em pagamentos, compras, assinaturas, matrículas nem na recorrência do Asaas.

## Migração de dados (espelho nos produtos)
`node --import tsx src/scripts/migrate-standard-prices.ts` (dry-run, só leitura) e `--apply` (transação, idempotente). Em banco não local exige `STANDARD_PRICES_CONFIRM_SHARED_DB=sim` e aprovação do usuário (hmg = prod).
