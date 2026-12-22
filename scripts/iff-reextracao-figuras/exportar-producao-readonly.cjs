// Exporta, em transação somente leitura, o estado atual das questões do IFF e das cópias em monitores.
const fs=require('fs');const path=require('path');
const root=path.resolve(__dirname,'../..');
require(path.join(root,'backend/node_modules/dotenv')).config({path:path.join(root,'backend/.env'),quiet:true});
const {Client}=require(path.join(root,'backend/node_modules/pg'));
async function main(){
  const out=process.argv[2];if(!out)throw Error('Uso: exportar-producao-readonly.cjs <saida.json>');
  const db=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:15000});await db.connect();
  try{
    await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const items=(await db.query(`select id,provider,provider_question_id,exam_year,subject,topic,subtopic,subsubtopic,taxonomy_path,statement_html,statement_text,alternatives,correct_answer,image_urls,raw_payload,content_hash,status,created_at,updated_at from public.question_bank_items where provider_question_id ilike 'iff-%' order by provider_question_id`)).rows;
    const t=(await db.query(`select to_regclass('public.question_bank_item_images') as t`)).rows[0].t;
    const images=t?(await db.query(`select i.* from public.question_bank_item_images i join public.question_bank_items q on q.id=i.question_bank_item_id where q.provider_question_id ilike 'iff-%' order by q.provider_question_id,i.position`)).rows:null;
    const copies=(await db.query(`select c.id,c.question_bank_item_id,c.monitor_id,c.topic_id,c.subtopic_id,c.text,c.alternatives,c.correct_answer,c.text_hash,c.status,c.metadata->'statementHtml' as statement_html,c.metadata->'imageUrls' as image_urls,c.updated_at from public.questions c join public.question_bank_items q on q.id=c.question_bank_item_id where q.provider_question_id ilike 'iff-%' order by c.monitor_id,q.provider_question_id`)).rows;
    const attempts=(await db.query(`select count(*)::int n from information_schema.tables where table_schema='public' and table_name='student_question_attempts'`)).rows[0].n;
    await db.query('ROLLBACK');
    fs.writeFileSync(out,JSON.stringify({exportedAt:new Date().toISOString(),readOnly:true,items,imagesTable:images,copies,attemptsTableExists:attempts===1},null,1));
    console.log(JSON.stringify({items:items.length,images:images&&images.length,copies:copies.length,monitors:[...new Set(copies.map(c=>c.monitor_id))].length}));
  }finally{await db.end()}
}
main().catch(e=>{console.error('Falha:',e.message);process.exitCode=1});
