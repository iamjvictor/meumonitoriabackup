import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../core/errors/app-error.js';
import { serializable, setPositions } from './transaction.js';
export const reorderInputSchema=z.object({kind:z.enum(['subject','topic','subtopic','subsubtopic']),parentId:z.string().uuid(),expectedIds:z.array(z.string().uuid()).max(10_000),orderedIds:z.array(z.string().uuid()).max(10_000)}).strict();
export function validateSiblingOrder(existing:string[],requested:string[]) { return existing.length===requested.length && new Set(requested).size===requested.length && requested.every(id=>existing.includes(id)); }
export function temporaryPositions(positions:number[]) { const min=Math.min(0,...positions);if(min-positions.length < -2147483648) throw new Error('No room for temporary positions');return positions.map((_,i)=>min-i-1); }
function fail(code:string,statusCode:number,message:string):never {throw new AppError({code,statusCode,publicMessage:message});}
export async function reorderSiblings(userId:string,monitorId:string,raw:unknown,db:PrismaClient=prisma) {
 const parsed=reorderInputSchema.safeParse(raw);if(!parsed.success)fail('VALIDATION_ERROR',400,'Ordem inválida.');const {kind,parentId,expectedIds,orderedIds}=parsed.data;
 return serializable(db,async tx=>{
  const owner=await tx.$queryRaw<Array<{id:string}>>`SELECT m.id FROM monitors m JOIN teachers t ON t.id=m.teacher_id WHERE m.id=${monitorId}::uuid AND t.user_id=${userId}::uuid FOR UPDATE OF m`;
  if(!owner.length)fail('MONITOR_NOT_FOUND',404,'Monitor não encontrado.');
  let delegate:any,where:Record<string,string>;
  if(kind==='subject'){if(parentId!==monitorId)fail('PARENT_NOT_FOUND',404,'Pasta não encontrada.');delegate=tx.monitorSubject;where={monitorId};}
  else if(kind==='topic'){if(!await tx.monitorSubject.findFirst({where:{id:parentId,monitorId},select:{id:true}}))fail('PARENT_NOT_FOUND',404,'Pasta não encontrada.');delegate=tx.monitorTopic;where={subjectId:parentId};}
  else if(kind==='subtopic'){if(!await tx.monitorTopic.findFirst({where:{id:parentId,subject:{monitorId}},select:{id:true}}))fail('PARENT_NOT_FOUND',404,'Pasta não encontrada.');delegate=tx.monitorSubtopic;where={monitorTopicId:parentId};}
  else {if(!await tx.monitorSubtopic.findFirst({where:{id:parentId,monitorTopic:{subject:{monitorId}}},select:{id:true}}))fail('PARENT_NOT_FOUND',404,'Pasta não encontrada.');delegate=tx.monitorSubsubtopic;where={monitorSubtopicId:parentId};}
  const current=await delegate.findMany({where,select:{id:true,position:true},orderBy:{position:'asc'}}) as Array<{id:string,position:number}>;
  if(current.length!==expectedIds.length || current.some((x,i)=>x.id!==expectedIds[i]) || !validateSiblingOrder(current.map(x=>x.id),orderedIds))fail('STALE_STRUCTURE',409,'A estrutura mudou. Atualize e tente novamente.');
  const temp=temporaryPositions(current.map(x=>x.position));
  const table=kind==='subject'?'monitor_subjects':kind==='topic'?'monitor_topics':kind==='subtopic'?'monitor_subtopics':'monitor_subsubtopics';
  await setPositions(tx,table,current.map((item,i)=>({id:item.id,position:temp[i]!})));
  await setPositions(tx,table,orderedIds.map((id,position)=>({id,position})));
  return {orderedIds};
 });
}
