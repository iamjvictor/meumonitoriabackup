import { Prisma, type PrismaClient } from '@prisma/client';
import { AppError } from '../../core/errors/app-error.js';
type NodeTable='monitor_subjects'|'monitor_topics'|'monitor_subtopics'|'monitor_subsubtopics';
export async function setPositions(tx:Prisma.TransactionClient,table:NodeTable,rows:Array<{id:string,position:number}>) {
 if(!rows.length)return;
 const allowed:NodeTable[]=['monitor_subjects','monitor_topics','monitor_subtopics','monitor_subsubtopics'];
 if(!allowed.includes(table))throw new Error('Tabela inválida');
 const values=Prisma.join(rows.map(row=>Prisma.sql`(${row.id}::uuid, ${row.position}::integer)`));
 await tx.$executeRaw(Prisma.sql`UPDATE ${Prisma.raw(`"${table}"`)} AS node SET position=v.position,updated_at=now() FROM (VALUES ${values}) AS v(id,position) WHERE node.id=v.id`);
}
export async function serializable<T>(db:PrismaClient,fn:(tx:Prisma.TransactionClient)=>Promise<T>):Promise<T>{
 try{return await db.$transaction(fn,{isolationLevel:'Serializable',maxWait:10_000,timeout:30_000});}catch(error){
  if(isSerializationConflict(error))throw new AppError({code:'STALE_STRUCTURE',statusCode:409,publicMessage:'A estrutura mudou. Atualize e tente novamente.',cause:error});
  if(typeof error==='object'&&error!==null&&'code' in error&&error.code==='P2028')throw new AppError({code:'TRANSACTION_UNAVAILABLE',statusCode:503,publicMessage:'Não foi possível concluir a reorganização. Atualize antes de tentar novamente.',cause:error});
  throw error;
 }
}

function isSerializationConflict(error:unknown):boolean {
 if(typeof error!=='object'||error===null||!('code' in error))return false;
 if(error.code==='P2034')return true;
 if(error.code!=='P2010'||!('meta' in error)||typeof error.meta!=='object'||error.meta===null)return false;
 const adapter='driverAdapterError' in error.meta?error.meta.driverAdapterError:undefined;
 if(typeof adapter!=='object'||adapter===null)return false;
 const cause='cause' in adapter?adapter.cause:undefined;
 return typeof cause==='object'&&cause!==null&&'kind' in cause&&cause.kind==='TransactionWriteConflict';
}
