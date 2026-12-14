import { describe, expect, it } from 'vitest';
import {
  matchEntityCreate,
  matchEntityIdSuffix,
  matchEntitiesLookup,
  entityIdAnnotation,
  peelEntityIdElement
} from '../src/backend/entityLookupTypeInference';
import { buildExprContext, expressionChildrenOf } from '../src/backend/typeExpressionAst';
import {
  resolveSelfPropertyAnnotation,
  type AnnotationResolver,
  type DefPropertyLocator,
  type DictValueResolver
} from '../src/backend/selfPropertyTypeInference';
import type { SyntaxNode } from '@lezer/common';

// TYP-ENTGET (task #74 P0-4 L1, 2026-12-11): KBEngine.entities.get(id) return type
// from entity-creation provenance. Acceptance:
// ① literal direct: KBEngine.createEntity("Monster", ...).id
// ② variable relay: tmp = createEntity(...); self.x = tmp.id
// → entities.get(...) infers the entity class (get adds | None).

const DEF_PROPERTIES: Record<string, { typeName: string | null; line: number; defFile: string }> = {
  // a def property typed uint64 would erase the entity class — provenance must win
  targetId: { typeName: 'uint64', line: 8, defFile: '/ws/scripts/entity_defs/Monster.def' }
};

const locator: DefPropertyLocator = async (fullPath: string) =>
  DEF_PROPERTIES[fullPath] ?? null;

const annotate: AnnotationResolver = (raw: string) =>
  raw === 'uint64' ? { annotation: 'int', reason: null } : { annotation: 'Any', reason: `type ${raw} unresolved` };

const dictValue: DictValueResolver = () => null;

const run = (lines: string[], searchLine: number, word: string, selfAccess?: { rootSymbol: string; currentSymbol: string; fullPath: string } | null) =>
  resolveSelfPropertyAnnotation(
    lines, searchLine, word, selfAccess ?? null, locator, annotate, dictValue
  );

/** parse a single expression text into the (ctx, node) pair the AST matchers take */
const parseExpr = (text: string): { ctx: ReturnType<typeof buildExprContext>; node: SyntaxNode } => {
  const ctx = buildExprContext([text]);
  const statement = ctx.parsed.root.firstChild;
  if (!statement) {
    throw new Error(`no statement parsed for: ${text}`);
  }
  const expr = expressionChildrenOf(statement)[0];
  if (!expr) {
    throw new Error(`no expression parsed for: ${text}`);
  }
  return { ctx, node: expr };
};

describe('entityLookupTypeInference matchers', () => {
  it('matchEntityCreate: sync family + literal entityType', () => {
    const a = parseExpr('KBEngine.createEntity("Monster", spaceId, pos, dir, {})');
    expect(matchEntityCreate(a.ctx, a.node))
      .toEqual({ entityType: 'Monster', api: 'createEntity' });
    const b = parseExpr('KBEngine.createEntityLocally("Avatar")');
    expect(matchEntityCreate(b.ctx, b.node))
      .toEqual({ entityType: 'Avatar', api: 'createEntityLocally' });
  });

  it('matchEntityCreate: callback family is not an entity object (honest null)', () => {
    for (const text of [
      'KBEngine.createEntityAnywhere("Monster", self.onDone)',
      'KBEngine.createEntityFromDBID("Monster", 1, cb)',
      'KBEngine.lookUpEntityByDBID("Monster", 1, cb)',
      'KBEngine.deleteEntityByDBID("Monster", 1, cb)'
    ]) {
      const parsed = parseExpr(text);
      expect(matchEntityCreate(parsed.ctx, parsed.node), text).toBeNull();
    }
  });

  it('matchEntityCreate: non-literal entityType is never claimed', () => {
    for (const text of [
      'KBEngine.createEntity(typeName, 1)',
      'KBEngine.createEntity(f"{name}", 1)',
      'KBEngine.createEntity()'
    ]) {
      const parsed = parseExpr(text);
      expect(matchEntityCreate(parsed.ctx, parsed.node), text).toBeNull();
    }
  });

  it('matchEntityIdSuffix / matchEntitiesLookup shapes', () => {
    const idDirect = parseExpr('KBEngine.createEntity("M", 1).id');
    expect(matchEntityIdSuffix(idDirect.ctx, idDirect.node))
      .toEqual({ base: expect.objectContaining({ name: 'CallExpression' }) });
    const tmpId = parseExpr('tmp.id');
    expect(matchEntityIdSuffix(tmpId.ctx, tmpId.node))
      .toEqual({ base: expect.objectContaining({ name: 'VariableName' }) });
    const tmpName = parseExpr('tmp.name');
    expect(matchEntityIdSuffix(tmpName.ctx, tmpName.node)).toBeNull();

    const getForm = parseExpr('KBEngine.entities.get(self.targetId)');
    expect(matchEntitiesLookup(getForm.ctx, getForm.node))
      .toEqual({ arg: expect.objectContaining({ name: 'MemberExpression' }), isSubscript: false });
    const subForm = parseExpr('KBEngine.entities[self.targetId]');
    expect(matchEntitiesLookup(subForm.ctx, subForm.node))
      .toEqual({ arg: expect.objectContaining({ name: 'MemberExpression' }), isSubscript: true });
    const twoArgs = parseExpr('KBEngine.entities.get(a, b)');
    expect(matchEntitiesLookup(twoArgs.ctx, twoArgs.node)).toBeNull();
    const values = parseExpr('KBEngine.entities.values()');
    expect(matchEntitiesLookup(values.ctx, values.node)).toBeNull();
    const bare = parseExpr('KBEngine.entities');
    expect(matchEntitiesLookup(bare.ctx, bare.node)).toBeNull();
  });

  it('EntityId annotation round-trip', () => {
    expect(entityIdAnnotation('Monster')).toBe('EntityId[Monster]');
    expect(peelEntityIdElement('EntityId[Monster]')).toBe('Monster');
    expect(peelEntityIdElement('Monster')).toBeNull();
    expect(peelEntityIdElement('EntityId[]')).toBeNull();
  });
});

describe('TYP-ENTGET entities.get return type', () => {
  it('① literal direct: create call .id → entities.get → Monster | None', async () => {
    const result = await run([
      'def f(self):',
      '    self.monsterId = KBEngine.createEntity("Monster", 1, pos, dir, {}).id',
      '    target = KBEngine.entities.get(self.monsterId)'
    ], 2, 'target');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Monster | None');
    expect(result!.kind).toBe('element');
  });

  it('② variable relay: tmp = createEntity; self.x = tmp.id → get → Monster | None', async () => {
    const result = await run([
      'def f(self):',
      '    tmp = KBEngine.createEntity("Monster", 1, pos, dir, {})',
      '    self.monsterId = tmp.id',
      '    target = KBEngine.entities.get(self.monsterId)'
    ], 3, 'target');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Monster | None');
  });

  it('one-liner: entities.get(createEntity("M",...).id) → M | None', async () => {
    const result = await run([
      'def f(self):',
      '    target = KBEngine.entities.get(KBEngine.createEntity("Avatar", 1).id)'
    ], 1, 'target');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Avatar | None');
  });

  it('entities.get(self.e.id) where self.e = createEntity → T | None', async () => {
    const result = await run([
      'def f(self):',
      '    self.e = KBEngine.createEntity("Monster", 1)',
      '    target = KBEngine.entities.get(self.e.id)'
    ], 2, 'target');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Monster | None');
  });

  it('subscript form: entities[id] → T (raises when absent, no | None)', async () => {
    const result = await run([
      'def f(self):',
      '    self.monsterId = KBEngine.createEntity("Monster", 1).id',
      '    target = KBEngine.entities[self.monsterId]'
    ], 2, 'target');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Monster');
  });

  it('createEntityLocally is the sync twin → typed; createEntityAnywhere is not', async () => {
    const local = await run([
      'def f(self):',
      '    target = KBEngine.entities.get(KBEngine.createEntityLocally("Avatar", 1).id)'
    ], 1, 'target');
    expect(local).not.toBeNull();
    expect(local!.annotation).toBe('Avatar | None');

    const anywhere = await run([
      'def f(self):',
      '    e = KBEngine.createEntityAnywhere("Avatar", self.onDone)',
      '    target = KBEngine.entities.get(e.id)'
    ], 2, 'target');
    expect(anywhere).toBeNull();
  });

  it('id with no create provenance → honest null (def uint64 does not erase and does not invent)', async () => {
    const result = await run([
      'def f(self):',
      '    target = KBEngine.entities.get(self.targetId)'
    ], 1, 'target');
    // targetId is a def property typed uint64 — provenance has no create write, so
    // entities.get stays an honest miss (never "int" and never a guessed entity class)
    expect(result).toBeNull();
  });

  it('bare int local → honest null', async () => {
    const result = await run([
      'def f(self):',
      '    eid = 123',
      '    target = KBEngine.entities.get(eid)'
    ], 2, 'target');
    expect(result).toBeNull();
  });

  it('hover self.X create-provenance id → EntityId[T]', async () => {
    const result = await run([
      'def f(self):',
      '    self.monsterId = KBEngine.createEntity("Monster", 1).id'
    ], 1, 'monsterId', { rootSymbol: 'monsterId', currentSymbol: 'monsterId', fullPath: 'monsterId' });
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EntityId[Monster]');
    expect(result!.reason).toContain('创建调用点');
  });

  it('hover tmp (create call) → entity class name', async () => {
    const result = await run([
      'def f(self):',
      '    tmp = KBEngine.createEntity("Monster", 1)'
    ], 1, 'tmp');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Monster');
  });

  it('hover tmp.id → EntityId[Monster]', async () => {
    const result = await run([
      'def f(self):',
      '    tmp = KBEngine.createEntity("Monster", 1)',
      '    eid = tmp.id'
    ], 2, 'eid');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EntityId[Monster]');
  });

  it('two-hop name relay stays bounded: a = create; b = a.id; get(b)', async () => {
    const result = await run([
      'def f(self):',
      '    a = KBEngine.createEntity("Monster", 1)',
      '    b = a.id',
      '    target = KBEngine.entities.get(b)'
    ], 3, 'target');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Monster | None');
  });

  it('member after get is not adopted (sub-member face)', async () => {
    const result = await run([
      'def f(self):',
      '    target = KBEngine.entities.get(self.monsterId).hp'
    ], 1, 'target');
    expect(result).toBeNull();
  });

  // batch 160 (user order 2026-12-12 "self.leftSwin = the id of a creatEntity
  // object; elsewhere KBEngine.entities.get(self.leftSwin) has no type hint"):
  // self.X is instance state, a write in a sibling method is visible to later
  // methods (classScope class-level visibility).

  it('③ cross-method write→read (same class): setup writes, use() reads → T | None', async () => {
    const result = await run([
      'class Avatar(Entity):',
      '    def setup(self):',
      '        self.leftSwin = KBEngine.createEntity("Swim", 1).id',
      '    def use(self):',
      '        target = KBEngine.entities.get(self.leftSwin)'
    ], 4, 'target');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Swim | None');
  });

  it('cross-method object write + .id suffix at the read → T | None (批160)', async () => {
    const result = await run([
      'class Avatar(Entity):',
      '    def setup(self):',
      '        self.leftSwin = KBEngine.createEntity("Swim", 1)',
      '    def use(self):',
      '        target = KBEngine.entities.get(self.leftSwin.id)'
    ], 4, 'target');
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Swim | None');
  });

  it('cross-class write is never adopted (classScope does not leak across classes)', async () => {
    const result = await run([
      'class A(Entity):',
      '    def setup(self):',
      '        self.leftSwin = KBEngine.createEntity("Swim", 1).id',
      'class B(Entity):',
      '    def use(self):',
      '        target = KBEngine.entities.get(self.leftSwin)'
    ], 5, 'target');
    expect(result).toBeNull();
  });

  it('entity object stored directly (not its .id): get() takes an id → honest miss', async () => {
    const result = await run([
      'class Avatar(Entity):',
      '    def setup(self):',
      '        self.leftSwin = KBEngine.createEntity("Swim", 1)',
      '    def use(self):',
      '        target = KBEngine.entities.get(self.leftSwin)'
    ], 4, 'target');
    expect(result).toBeNull();
  });
});
