# Cursos em vídeo: API e implantação

## Materiais complementares do curso

`VideoCourseMaterial` representa imagens, slides e PDFs anexados diretamente a `VideoCourse`; o modelo legado `StudentMaterial` continua ligado a `Monitor`. A migração aditiva `20261126000300_video_course_materials` foi criada, mas não aplicada a banco compartilhado.

### Rotas

- Professor: `GET` e `POST /api/v1/teachers/me/courses/:courseId/materials`, `DELETE /api/v1/teachers/me/courses/:courseId/materials/:materialId`.
- Professor abre arquivo por `GET /api/v1/teachers/me/courses/:courseId/materials/:materialId/download`.
- Aluno lista por `GET /api/v1/student/courses/:courseId/materials` e baixa por `GET /api/v1/student/courses/:courseId/materials/:materialId/download`.
- O API valida titularidade do curso do professor; para aluno, revalida curso `PUBLISHED` e matrícula `ACTIVE` não revogada e dentro da vigência em toda listagem e download.
- Upload multipart aceita PNG, JPG/JPEG, WebP, PPT, PPTX, ODP e PDF até 50 MiB. O backend confere extensão, MIME e assinatura inicial do arquivo.
- Downloads passam pelo API com `Content-Disposition: attachment` e `Cache-Control: private, no-store`; nenhum objeto público ou URL GCS é retornado.

### Google Cloud Storage

Configuração necessária em runtime:

- `COURSE_MATERIALS_GCS_BUCKET`: bucket dedicado aos materiais do curso.
- `GOOGLE_CLOUD_PROJECT`: projeto GCP; pode ser inferido pelo ADC em produção.
- Credenciais por Application Default Credentials/Workload Identity. Para credenciais locais, `GOOGLE_APPLICATION_CREDENTIALS` deve apontar para arquivo fora do repositório; não salve chaves em `.env`, commits, frontend ou logs.
- Configure o bucket com Uniform bucket-level access e Public access prevention. A identidade do backend precisa criar, ler e remover objetos no bucket (`roles/storage.objectAdmin` no bucket ou papel customizado equivalente). O backend não define ACL pública e não precisa de permissão de assinatura, pois usa proxy autenticado.
- Sem bucket configurado, operações de armazenamento respondem `503 COURSE_MATERIALS_STORAGE_NOT_CONFIGURED`; falhas de GCS retornam erro controlado.

Para o emulador isolado provisionado pela Infraestrutura, configure `STORAGE_EMULATOR_HOST=http://127.0.0.1:59444`, `GOOGLE_CLOUD_PROJECT=teste` e `COURSE_MATERIALS_GCS_BUCKET=mmia-materiais-teste`; crie o bucket se necessário conforme `Shared/mmia-cursos-e2e/LEIA-ME.md`. Com essas variáveis exportadas, rode:

```bash
node --import tsx --test src/modules/video-courses/__tests__/course-material-storage.test.ts
```

O fake-gcs-server é volátil e não valida IAM, política de acesso ou equivalência total ao GCS; ele não substitui verificação do bucket de produção.

## Videoaulas

O arquivo fonte e os artefatos HLS das videoaulas ficam no GCS privado. A API cria uma sessão retomável GCS depois de validar professor, curso, aula e metadados; o navegador envia diretamente com `PUT` e progresso real; ao concluir, a API consulta metadados no GCS e compara tamanho e MIME declarados antes de enfileirar processamento. A sessão GCS é uma URL opaca portadora de capacidade para um único objeto; trate-a como segredo, não a registre e não a persista no cliente. A autorização da aplicação é revalidada no endpoint de conclusão e em cada leitura autenticada do manifesto/segmento.

A migração `20261126000100_video_courses` cria catálogo, módulos, aulas, versões de vídeo e jobs persistentes. Não foi aplicada a banco compartilhado neste trabalho.

A migração `20261126000100_video_courses` cria catálogo, módulos, aulas, versões de vídeo e jobs persistentes. Não foi aplicada a nenhum banco neste trabalho.

## Configuração necessária

Defina na API e no worker:

- `COURSE_VIDEOS_GCS_BUCKET`: bucket privado de origem e saída HLS (homologação indicada: `meumonitoria-hml-videoaulas`).
  Também guarda a capa do curso em `video-courses/<courseId>/cover/<uuid>` (JPEG/PNG/WebP, 16:9, até 5 MB; o front envia multipart à API, que grava no GCS).
  A capa é lida por URL assinada V4 de 1 h; a conta de serviço da API precisa poder assinar (`roles/iam.serviceAccountTokenCreator` em si mesma no Cloud Run). Não usa mais variáveis S3/AWS.
- Escada HLS: toda aula é recodificada em 720p (CRF 23, teto 1,8 Mb/s) e 360p (CRF 26, teto 600 kb/s), segmentos de 6 s,
  `hls/master.m3u8` + `hls/720p/` + `hls/360p/`. O player troca de qualidade pela conexão. Sem upscale.
- `R2_ACCOUNT_ID`, `R2_VIDEOS_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (opcional `R2_PLAYBACK_URL_TTL_SECONDS`, padrão 1 h):
  com tudo preenchido, o job também publica o HLS no Cloudflare R2. Configuração parcial é erro.
- `VIDEO_PLAYBACK_DELIVERY=r2`: a API continua servindo as playlists (autenticadas, matrícula revalidada a cada pedido),
  mas os segmentos viram URLs assinadas do R2 (egress grátis). Qualquer outro valor = proxy da API (rollback imediato).
  Antes de ligar, rode `src/scripts/video-r2/sync-hls-to-r2.ts --apply` para copiar vídeos antigos.
- Ordem obrigatória do rollout (a flag é global, sem fallback por vídeo; segmento ausente no R2 = 404 no player):
  1. `R2_*` no job `video-processor` (todo vídeo novo passa a ir para o R2);
  2. `sync-hls-to-r2.ts` em dry-run → `--apply` → dry-run de novo com `wouldCopy: 0` e `skippedHls: 0`;
  3. só então `VIDEO_PLAYBACK_DELIVERY=r2` + `R2_*` na API. Rollback: voltar a flag.
  Flag `r2` sem `R2_*` cai no proxy e registra `video.delivery_fallback`.
- URL assinada vale 1 h (`R2_PLAYBACK_URL_TTL_SECONDS`): cada leitura da playlist da variante gera URLs novas; o player, ao receber
  403 de segmento expirado, relê a playlist pela API (matrícula revalidada) e continua. Matrícula revogada ainda baixa os segmentos
  já listados até expirar (no máximo 1 h).
- HLS nativo (iPhone/Safari, sem Authorization): `GET /playback` também devolve `nativePlaybackUrl` com `?pt=` (token HMAC, só leitura de
  UMA aula de UM aluno, 15 min; `VIDEO_PLAYBACK_TOKEN_SECRET` ≥ 32 caracteres liga o recurso, `VIDEO_PLAYBACK_TOKEN_TTL_SECONDS` 60–3600).
  Cada playlist servida por token entrega às filhas (e aos segmentos do proxy) um token novo; segmentos do R2 seguem sem token nem cookie.
  Expirado/inválido → 401, outra aula/curso → 403, matrícula revogada → 404. O token fica fora de logs da aplicação (erros saem com `pt=[REDACTED]`);
  o log de requisições do Cloud Run registra a URL completa, então mantenha o TTL curto. hls.js continua com `playbackUrl` + Authorization.
- `PUBLIC_API_URL` define a origem de `playbackUrl`/`nativePlaybackUrl` (mesma origem do `NEXT_PUBLIC_API_URL` do front); sem ela vale protocolo + Host da requisição.
- Heartbeat: no máximo 1 pulso a cada 20 s por aluno e aula (excesso → 429, não registrado); `watchedSeconds` creditado é limitado ao
  relógio desde o último pulso (+2 s; primeiro pulso até 120 s). Estado em memória por instância da API.
- Observabilidade: `cloudrun/observability/video/README.md`.
- `GOOGLE_CLOUD_PROJECT` (ou projeto detectado por ADC).
- Application Default Credentials ou Workload Identity no runtime; não use chave JSON no código ou frontend.
- `STORAGE_EMULATOR_HOST` somente no ambiente de teste local.
- `VIDEO_COURSES_PROCESSOR_URL` e `VIDEO_COURSES_PROCESSOR_TOKEN` para worker remoto; o contrato envia origem e destino `{provider: "gcs", bucket, key/apiEndpoint}` e requer identidade de leitura/escrita no bucket.
- Opcional em dev isolado: `VIDEO_COURSES_PROCESSOR_MODE=LOCAL_FFMPEG` executa FFmpeg e ffprobe no processo worker e grava o HLS no mesmo bucket. Requer binários instalados e deve ser usado somente em desenvolvimento/teste.

Mantenha Uniform bucket-level access e Public Access Prevention. A API precisa criar sessões e consultar metadados; o worker remoto/local lê os fontes e grava `video-courses/*/hls/*`. Configure CORS do bucket para permitir `PUT` e `Content-Type` somente das origens exatas do frontend em uso. Use criptografia padrão e uma política de ciclo de vida para objetos incompletos/abandonados. Para produção, confirme IAM e CORS pelo guia `Shared/mmia-cursos-e2e/guia-gcs-homologacao.md` antes de conceder qualquer acesso.

Vídeos aceitam MP4, WebM e QuickTime, até 2 GiB. O browser usa a URL de sessão GCS em uma transferência com progresso; para recomeçar após interrupção, a UI pede o arquivo novamente e cria uma nova sessão. O endpoint GCS permite retomada por partes, mas a UI ainda não persiste/retoma o offset automaticamente. Capas aceitam JPEG, PNG ou WebP real em proporção 16:9, até 5 MiB; sua integração atual permanece separada da mudança de storage para videoaulas.

## Contrato do processador independente

Execute `npm run build` e depois `npm run worker:video-courses` no processo de worker separado. A fila é a tabela `video_course_processing_jobs`; o worker reivindica registros com `FOR UPDATE SKIP LOCKED`, recupera leases expirados e usa uma chave de idempotência persistida por execução; novas tentativas manuais geram outra chave.

O serviço configurado em `VIDEO_COURSES_PROCESSOR_URL` deve oferecer:

- `POST /v1/jobs` com bearer token. Corpo contém `videoId`, origem `{ provider: "gcs", bucket, key, apiEndpoint? }`, destino `{ provider: "gcs", bucket, apiEndpoint? }`, prefixo `video-courses/<videoId>/hls/` e `format: HLS_ADAPTIVE`.
- Resposta `202 {"status":"PROCESSING","jobId":"..."}`; o worker consulta `GET /v1/jobs/<jobId>` até um estado terminal.
- Resposta terminal `{"status":"READY","outputKey":"video-courses/<videoId>/hls/index.m3u8","durationSeconds":123}` ou `{"status":"FAILED","errorCode":"..."}`. O processador deve validar duração/codecs, produzir HLS adaptativo no bucket privado e tratar idempotência por `Idempotency-Key`.

Sem essas variáveis, o worker marca o vídeo como `FAILED` com `VIDEO_PROCESSOR_NOT_CONFIGURED`; não o considera pronto. Quando a configuração é adicionada, esse erro específico é retomado automaticamente. Falhas transitórias tentam até cinco vezes com espera crescente; o professor pode disparar nova tentativa de processamento pela rota `/video/retry`.

A prévia exige vídeo `READY` e usa proxy autenticado da API para o manifesto HLS e segmentos, com URLs relativas validadas e cache desativado. O aluno precisa de matrícula `ACTIVE` em curso `PUBLISHED`; curso e matrícula são verificados novamente para cada manifesto e segmento. O fake GCS testa fluxo de API/sessão, mas não valida assinatura, IAM, CORS, expiração ou políticas reais do bucket. A revisão não substitui homologação do bucket `meumonitoria-hml-videoaulas`.

### Perfil de compressão local (opcional)

O modo `VIDEO_COURSES_PROCESSOR_MODE=LOCAL_FFMPEG` usa perfil de aula no próprio worker local; o fluxo de produção remoto não é substituído nem alterado por esta opção.

- Se a fonte já é H.264 `yuv420p`, tem até 1920×1080, áudio ausente/AAC e bitrate de vídeo conhecido não superior a 12 Mb/s em 1080p ou 6 Mb/s abaixo de 1080p, o FFmpeg apenas remuxa para HLS (`-c copy`). Bitrate desconhecido não força recompressão.
- Fontes fora do perfil são convertidas para H.264 com `preset fast`, `CRF 20` e `yuv420p`. Acima de 1920×1080, a escala reduz com proporção preservada e sem upscale; se o transcode receber largura/altura ímpar, normaliza para dimensões divisíveis por 2. Áudio AAC existente é copiado; outro codec é convertido para AAC 160 kb/s sem forçar número de canais.
- CRF 20 e o preset fast favorecem texto nítido e menor tempo de CPU que presets mais lentos; não garantem redução em toda fonte. Remux evita perda adicional em fontes compatíveis, mas pode não diminuir tamanho. Restringir a 1080p reduz resolução de gravações maiores. O limite de 2 horas continua aplicado.
- Original e derivados ficam no bucket privado. O banco mantém chaves/metadata e o estado assíncrono atual; URLs de sessão de upload continuam efêmeras, não são referências persistidas. Player, autorização por matrícula, proxy HLS e fluxo remoto permanecem com os contratos existentes. Não há CDN neste caminho.

O processador remoto configurado em `VIDEO_COURSES_PROCESSOR_URL` fica fora deste repositório; `HLS_ADAPTIVE` por si só não comprova que ele adota o mesmo perfil. Confirmar seu código/versão e testar antes de esperar esta compressão fora do modo local. Os testes com fake GCS/emulador e FFmpeg local não demonstram IAM, CORS, URLs assinadas ou qualidade de aulas reais. Não foram criados recursos cloud nem custos.

Para rodar o E2E isolado de upload→HLS→playback/autorização, use bucket próprio no emulador GCS local, fixture sintética, binários `ffmpeg`/`ffprobe` e `VIDEO_COURSES_PROCESSOR_MODE=LOCAL_FFMPEG`; rode `node --import tsx --test src/modules/video-courses/__tests__/course-video-gcs.flow.test.ts`. A fixture e o bucket devem ser removidos depois do teste. Testes unitários do perfil: `node --import tsx --test src/modules/video-courses/__tests__/video-encoding-profile.test.ts src/modules/video-courses/__tests__/local-gcs-video-processor.test.ts`.
