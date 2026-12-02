import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { videoCoursesRoutes } from '../video-courses.routes.js';
const courseId = '11111111-1111-4111-8111-111111111111';
const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const c = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
function fixture(status = 'DRAFT') {
  const modules = [a,b,c].map((id, position) => ({ id, title: id, position, parentId: null as string | null, lessons: [] }));
  let writes = 0;
  const course = { id: courseId, title: 'Curso', status, teacherId: 'teacher-1', priceCents: 0, teacher: {}, modules, updatedAt: new Date() };
  const db: any = { videoCourse: { async findFirst() { return course; } }, videoCourseModule: {
    async findMany() { return modules.map(({id,parentId}) => ({id,parentId})); },
    async update({where,data}: any) { writes++; Object.assign(modules.find((m) => m.id === where.id)!, data); },
  } };
  db.$transaction = async (fn: any) => fn({ ...db, async $queryRaw() {} });
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  return { app, modules, getWrites: () => writes, ready: app.register(videoCoursesRoutes, { db, auth: async (req: any) => { req.user = { id: 'owner', role: 'teacher' }; }, storageEnv: {} } as any) };
}
test('move pasta para subpasta e preserva módulos', async () => {
  const f = fixture(); await f.ready;
  try { const res = await f.app.inject({ method:'PUT', url:`/${courseId}/modules/tree`, payload:{modules:[{id:a,parentId:null},{id:b,parentId:a},{id:c,parentId:b}]} });
    assert.equal(res.statusCode,200,res.body); assert.equal(f.modules[2]!.parentId,b); assert.deepEqual(res.json().data.modules.map((m:any)=>m.parentId),[null,a,b]);
  } finally { await f.app.close(); }
});
test('ciclos e IDs externos não escrevem', async () => {
  const f = fixture(); await f.ready;
  try { for(const modules of [[{id:a,parentId:b},{id:b,parentId:a},{id:c,parentId:null}],[{id:a,parentId:null},{id:b,parentId:null},{id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',parentId:null}]]) {
    const res = await f.app.inject({method:'PUT',url:`/${courseId}/modules/tree`,payload:{modules}}); assert.equal(res.statusCode,422,res.body);
  } assert.equal(f.getWrites(),0); } finally { await f.app.close(); }
});
test('curso publicado não altera pastas', async () => {
  const f=fixture('PUBLISHED'); await f.ready; try {const res=await f.app.inject({method:'PUT',url:`/${courseId}/modules/tree`,payload:{modules:[{id:a,parentId:null},{id:b,parentId:a},{id:c,parentId:b}]}}); assert.equal(res.statusCode,409);assert.equal(f.getWrites(),0);}finally{await f.app.close();}
});
test('ordem antiga não desmonta hierarquia existente', async () => {
  const f = fixture(); f.modules[1]!.parentId = a; await f.ready;
  try {
    const res = await f.app.inject({ method:'PUT', url:`/${courseId}/modules/order`, payload:{moduleIds:[b,a,c]} });
    assert.equal(res.statusCode,422,res.body); assert.equal(f.getWrites(),0);
  } finally { await f.app.close(); }
});
test('professor sem acesso ao curso não consegue mover pastas', async () => {
  let writes = 0;
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(videoCoursesRoutes, { db: { videoCourse: { async findFirst() { return null; } }, async $transaction() { writes++; } }, auth: async (req: any) => { req.user = { id:'another-teacher', role:'teacher' }; }, storageEnv:{} } as any);
  try { const res = await app.inject({method:'PUT',url:`/${courseId}/modules/tree`,payload:{modules:[{id:a,parentId:null}]}}); assert.equal(res.statusCode,404); assert.equal(writes,0); } finally { await app.close(); }
});
