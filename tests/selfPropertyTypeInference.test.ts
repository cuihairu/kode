import { describe, expect, it } from 'vitest';
import { resolveSelfPropertyAnnotation } from '../src/backend/selfPropertyTypeInference';
import type { PythonSelfAccess } from '../src/backend/pythonLanguageUtils';

// TYP-ARRAY:def 属性访问的类型推导与数组元素类型(2026-10-30 用户反馈
// self.equip_track_list 仍 Any;EQUIP_TRACK_LIST 是 list,取出元素应能推导元素
// 类型而不是 Any)。验收 ①-④:容器注解/元素类型/赋值延续/诚实 Any+reason。
// prove-red:元素类型推导用例(测试 2/3)在修复前无此推导面——旧 hover 只走
// 内建属性面,`for x in self.a` / `x = self.a[i]` 取不出 <of> 元素型(回普通
// hover 链,无类型显示);本文件锁住修复后行为。

// —— 注入面:def 属性定位(与 entityMappingManager.resolvePropertyDefinitionInfo 同形)
const DEF_PROPERTIES: Record<string, { typeName: string | null; line: number; defFile: string }> = {
  equip_track_list: { typeName: 'EQUIP_TRACK_LIST', line: 12, defFile: '/ws/scripts/entity_defs/Hero.def' },
  equip_track_list_empty: { typeName: 'EQUIP_TRACK_LIST_EMPTY', line: 13, defFile: '/ws/scripts/entity_defs/Hero.def' },
  cycle_attr: { typeName: 'CYCLE_TYPE', line: 14, defFile: '/ws/scripts/entity_defs/Hero.def' },
  missing_attr: { typeName: 'NO_SUCH_TYPE', line: 15, defFile: '/ws/scripts/entity_defs/Hero.def' },
  single_attr: { typeName: 'int', line: 16, defFile: '/ws/scripts/entity_defs/Hero.def' },
  no_type_attr: { typeName: null, line: 17, defFile: '/ws/scripts/entity_defs/Hero.def' },
  matrix: { typeName: 'EQUIP_TRACK_LIST_MATRIX', line: 18, defFile: '/ws/scripts/entity_defs/Hero.def' },
  funnel_list: { typeName: 'FUNNEL_LIST', line: 19, defFile: '/ws/scripts/entity_defs/Hero.def' },
  mixed_list: { typeName: 'MIXED_LIST', line: 20, defFile: '/ws/scripts/entity_defs/Hero.def' },
  empty_dict: { typeName: 'EMPTY_DICT', line: 21, defFile: '/ws/scripts/entity_defs/Hero.def' },
  string_map: { typeName: 'STRING_MAP', line: 22, defFile: '/ws/scripts/entity_defs/Hero.def' },
  nested_map: { typeName: 'NESTED_MAP', line: 23, defFile: '/ws/scripts/entity_defs/Hero.def' },
  track_dict: { typeName: 'TRACK_DICT', line: 24, defFile: '/ws/scripts/entity_defs/Hero.def' },
  py_map: { typeName: 'PY_DICT', line: 25, defFile: '/ws/scripts/entity_defs/Hero.def' },
  funnel_skin: { typeName: 'int', line: 26, defFile: '/ws/scripts/entity_defs/Hero.def' },
  funnel_id: { typeName: 'int', line: 27, defFile: '/ws/scripts/entity_defs/Hero.def' }
};

const locator = async (fullPath: string, _root: string) =>
  DEF_PROPERTIES[fullPath] ?? null;

// —— 注入面:类型名 → 注解(与 definitionWorkspace.resolveEntityAnnotationTypeWithReason 同形)
const TYPES: Record<string, { annotation: string; reason: string | null }> = {
  EQUIP_TRACK_LIST: { annotation: 'FixedArray[EQUIP_INFO]', reason: null },
  EQUIP_TRACK_LIST_EMPTY: { annotation: 'FixedArray[Any]', reason: null },
  EQUIP_TRACK_LIST_MATRIX: { annotation: 'FixedArray[FixedArray[EQUIP_INFO]]', reason: null },
  CYCLE_TYPE: { annotation: 'Any', reason: '别名链成环,无法排出依赖序,整链跳过' },
  NO_SUCH_TYPE: { annotation: 'Any', reason: '类型 NO_SUCH_TYPE 未在 types.xml/alias.xml 解析到,回退 Any' },
  int: { annotation: 'int', reason: null },
  // FIXED_DICT → 注解落 TypedDict 类名本身(resolveTypeName 口径)
  FUNNEL_LIST: { annotation: 'FUNNEL_LIST', reason: null },
  MIXED_LIST: { annotation: 'MIXED_LIST', reason: null },
  EMPTY_DICT: { annotation: 'EMPTY_DICT', reason: null },
  STRING_MAP: { annotation: 'Dict[str, EQUIP_INFO]', reason: null },
  NESTED_MAP: { annotation: 'Dict[str, FixedArray[EQUIP_INFO]]', reason: null },
  TRACK_DICT: { annotation: 'TRACK_DICT', reason: null },
  PY_DICT: { annotation: 'dict', reason: null }
};

const annotate = (raw: string): { annotation: string; reason: string | null } =>
  TYPES[raw] ?? { annotation: 'Any', reason: `类型 ${raw} 未在 types.xml/alias.xml 解析到,回退 Any` };

// TYP-DICTGET 注入面:容器注解 → dict 值型(与 hover 接线 resolveEntityFixedDictMember
// 'get' 面 `${union} | None` 剥 None 尾同形);非 FIXED_DICT 名 → null(诚实)
const DICT_VALUES: Record<string, string> = {
  FUNNEL_LIST: 'FUNNEL',
  MIXED_LIST: 'FUNNEL | OTHER',
  EMPTY_DICT: 'Any',
  TRACK_DICT: 'FixedArray[EQUIP_INFO]'
};

// TYP-DICTGET literal-key field face (FIXED_DICT property name -> exact field type): mirrors the real
// hover/inlay resolveEntityFixedDictMember field face (member=key, isCall=false). A field hit -> the
// field type (without | None); a miss / non-literal key -> falls back to the value union (DICT_VALUES above).
const DICT_FIELDS: Record<string, Record<string, string>> = {
  // FUNNEL_LIST's fields: only "funnelId" is a field name
  FUNNEL_LIST: { funnelId: 'int' },
  // TRACK_DICT's fields (composite shape: the field type is itself a FixedArray; [0] then subscripts the element type)
  TRACK_DICT: { id: 'FixedArray[EQUIP_INFO]' }
};

const selfAccess = (fullPath: string): PythonSelfAccess => ({
  rootSymbol: fullPath.split('.')[0],
  currentSymbol: fullPath,
  fullPath
});

// TYP-DICTGET injection face (with keyLiteral): a literal key hitting a field -> the field type; otherwise falls back to the value union.
// Same semantics as the real hover/inlay resolveEntityFixedDictMember wiring: member=keyLiteral, isCall=false.
// A field hit returns the exact type (without | None); a null keyLiteral or a non-field key -> falls back to the 'get' union.
const dictValue = (annotation: string, keyLiteral?: string | null): string | null => {
  if (keyLiteral != null) {
    const fieldType = DICT_FIELDS[annotation]?.[keyLiteral];
    if (fieldType !== undefined) {
      return fieldType;
    }
  }
  return DICT_VALUES[annotation] ?? null;
};

const run = (
  lines: string[],
  hoverLine: number,
  word: string,
  access: PythonSelfAccess | null,
  getDictValue?: (annotation: string, keyLiteral?: string | null) => string | null
) => resolveSelfPropertyAnnotation(lines, hoverLine, word, access, locator, annotate, getDictValue);

describe('TYP-ARRAY def 属性类型推导(容器注解,①)', () => {
  it('self.<def 属性> → 声明类型别名断到内建(容器注解)', async () => {
    const result = await run(
      ['item = self.equip_track_list[0]'],
      0,
      'equip_track_list',
      selfAccess('equip_track_list')
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FixedArray[EQUIP_INFO]');
    expect(result!.kind).toBe('def-property');
    expect(result!.propertyName).toBe('equip_track_list');
    expect(result!.defFile).toBe('/ws/scripts/entity_defs/Hero.def');
    expect(result!.defLine).toBe(12);
    expect(result!.expr).toBe('self.equip_track_list');
  });

  it('def 属性未声明 <Type> → 诚实 Any + reason(不伪造)', async () => {
    const result = await run(
      ['x = self.no_type_attr'],
      0,
      'no_type_attr',
      selfAccess('no_type_attr')
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Any');
    expect(result!.reason).toContain('未声明 <Type>');
  });
});

describe('TYP-ARRAY 元素类型推导(②,prove-red 面)', () => {
  it('for x in self.<def 属性>: → <of> 元素类型', async () => {
    const result = await run(['for item in self.equip_track_list:'], 0, 'item', null);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
    expect(result!.kind).toBe('element');
    expect(result!.expr).toBe('item');
  });

  it('x = self.<def 属性>[i] → <of> 元素类型', async () => {
    const result = await run(['first = self.equip_track_list[0]'], 0, 'first', null);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
    expect(result!.kind).toBe('element');
    expect(result!.expr).toBe('first');
  });

  it('赋值局部变量延续推导:items = self.a; first = items[0] → 元素型', async () => {
    const result = await run(
      ['items = self.equip_track_list', 'first = items[0]'],
      1,
      'first',
      null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
    expect(result!.kind).toBe('element');
  });

  it('for 迭代变量延续推导:items = self.a; for item in items: → 元素型', async () => {
    const result = await run(
      ['items = self.equip_track_list', 'for item in items:'],
      1,
      'item',
      null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
    expect(result!.kind).toBe('element');
  });

  it('嵌套下标 self.matrix[i][j] → 元素型的元素型(嵌套 ARRAY)', async () => {
    const result = await run(
      ['cell = self.matrix[0][0]'],
      0,
      'cell',
      null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
    expect(result!.kind).toBe('element');
  });

  it('非数组下标(x = self.single_attr; y = x[0])→ 不接管,诚实 null', async () => {
    const result = await run(
      ['x = self.single_attr', 'y = x[0]'],
      1,
      'y',
      null
    );
    expect(result).toBeNull();
  });

  it('变量间接超界(a=b=c=self.a; y=c[0])→ 不接管,诚实 null(防环/长链)', async () => {
    const result = await run(
      ['a = self.equip_track_list', 'b = a', 'c = b', 'y = c[0]'],
      3,
      'y',
      null
    );
    expect(result).toBeNull();
  });
});

describe('TYP-ARRAY 诚实 Any + reason(④)', () => {
  it('空 <of>(FixedArray[Any])取元素 → Any + reason', async () => {
    const result = await run(['for item in self.equip_track_list_empty:'], 0, 'item', null);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Any');
    expect(result!.reason).toContain('缺 <of>');
  });

  it('别名链成环 → Any + reason(不伪造)', async () => {
    const result = await run(['x = self.cycle_attr'], 0, 'cycle_attr', selfAccess('cycle_attr'));
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Any');
    expect(result!.reason).toContain('成环');
  });

  it('类型缺失(未注册)→ Any + reason(不伪造)', async () => {
    const result = await run(['x = self.missing_attr'], 0, 'missing_attr', selfAccess('missing_attr'));
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Any');
    expect(result!.reason).toContain('未在 types.xml/alias.xml 解析到');
  });
});

describe('TYP-ARRAY 不接管面(能推才显)', () => {
  it('非 def 属性(self.unknown)→ null(落回普通 hover 链)', async () => {
    const result = await run(['x = self.unknown'], 0, 'unknown', selfAccess('unknown'));
    expect(result).toBeNull();
  });

  it('FIXED_DICT 子成员(self.a.field)→ 不接管(子成员面另管)', async () => {
    const result = await run(
      ['name = self.equip_track_list[0].name'],
      0,
      'name',
      null
    );
    expect(result).toBeNull();
  });

  it('普通赋值非 def 来源(x = 5)→ null(不伪造)', async () => {
    const result = await run(['x = 5'], 0, 'x', null);
    expect(result).toBeNull();
  });
});

// TYP-DICTGET(2026-11-24 用户令):def 属性 dict.get() 赋值的类型推导——
// `funnel = self.funnel_list.get(id)` → funnel 推 FUNNEL(FIXED_DICT 值并)。
// prove-red:修复前 resolveExpr 只认下标后缀形态(splitSubscripts),.get(...)
// 调用形态不认,hover 是空。
describe('TYP-DICTGET dict.get() 赋值类型推导', () => {
  it('funnel = self.funnel_list.get(id) → funnel 推 FUNNEL(FIXED_DICT 值并)', async () => {
    const result = await run(['funnel = self.funnel_list.get(id)'], 0, 'funnel', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FUNNEL');
    expect(result!.kind).toBe('element');
    expect(result!.expr).toBe('funnel');
    expect(result!.propertyName).toBe('funnel_list');
    expect(result!.defFile).toBe('/ws/scripts/entity_defs/Hero.def');
    expect(result!.defLine).toBe(19);
    // 诚实面:get 键可能不存在,值可能 None
    expect(result!.reason).toContain('None');
  });

  it('Dict[K, V] 文本形态 → 取 V', async () => {
    const result = await run(['info = self.string_map.get("k")'], 0, 'info', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
    expect(result!.kind).toBe('element');
  });

  it('Dict[K, V] 嵌套值型(顶层逗号不误切)→ 取 V 整体', async () => {
    const result = await run(['tracks = self.nested_map.get("k")'], 0, 'tracks', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FixedArray[EQUIP_INFO]');
  });

  it('字面量 key 命中字段:.get("funnelId") → 精确字段类型 int(不带 | None)', async () => {
    const result = await run(['id = self.funnel_list.get("funnelId")'], 0, 'id', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
    expect(result!.kind).toBe('element');
    expect(result!.expr).toBe('id');
  });

  it('字面量 key 未命中字段:.get("nope") → 回落 value union', async () => {
    const result = await run(['v = self.funnel_list.get("nope")'], 0, 'v', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FUNNEL');
  });

  it('变量 key(非字面量):.get(k) → 回落 value union(不猜 key)', async () => {
    const result = await run(['v = self.funnel_list.get(key)'], 0, 'v', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FUNNEL');
  });

  it('字面量 key 命中字段 + 带参数再剥下标:字段型为 FixedArray → 元素型', async () => {
    const result = await run(['first = self.track_dict.get("id")[0]'], 0, 'first', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
  });

  it('组合形态 self.a.get(k)[0] → 值型再剥下标(与既有下标循环按序组合)', async () => {
    const result = await run(['first = self.track_dict.get(k)[0]'], 0, 'first', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
    expect(result!.kind).toBe('element');
  });

  it('变量间接延续:items = self.funnel_list; funnel = items.get(id) → FUNNEL', async () => {
    const result = await run(
      ['items = self.funnel_list', 'funnel = items.get(id)'],
      1,
      'funnel',
      null,
      dictValue
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FUNNEL');
  });

  it('异构字段值并(FUNNEL | OTHER)→ 推并集不猜单型', async () => {
    const result = await run(['v = self.mixed_list.get(id)'], 0, 'v', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FUNNEL | OTHER');
  });

  it('FIXED_DICT 无字段声明(值并 Any)→ Any + reason 诚实', async () => {
    const result = await run(['v = self.empty_dict.get(id)'], 0, 'v', null, dictValue);
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Any');
    expect(result!.reason).toContain('None');
  });

  it('PY_DICT 负向(内建 dict 无键值声明)→ 诚实 null 不猜', async () => {
    const result = await run(['v = self.py_map.get(id)'], 0, 'v', null, dictValue);
    expect(result).toBeNull();
  });

  it('容器类型缺失(注解 Any)→ 诚实 null(不猜)', async () => {
    const result = await run(['v = self.missing_attr.get(id)'], 0, 'v', null, dictValue);
    expect(result).toBeNull();
  });

  it('注入缺失(不传 dictValue)→ .get 形态不接管,诚实 null', async () => {
    const result = await run(['funnel = self.funnel_list.get(id)'], 0, 'funnel', null);
    expect(result).toBeNull();
  });

  it('.get 非尾随调用(x = self.funnel_list.get)→ 不剥,诚实 null', async () => {
    const result = await run(['x = self.funnel_list.get'], 0, 'x', null, dictValue);
    expect(result).toBeNull();
  });

  it('.get 后接成员(x = self.funnel_list.get(k).name)→ 不接管(子成员面另管)', async () => {
    const result = await run(['x = self.funnel_list.get(k).name'], 0, 'x', null, dictValue);
    expect(result).toBeNull();
  });
});

// OR-UNION (2026-12-10 user order: `init_funnedl_id = self.funnel_skin or self.funnel_id`
// — both properties are int, why is the type not inferred? Even for different
// types it should be a `A | B` union).
// prove-red: before the fix resolveExpr only accepted a single expression (no
// or-split before splitSubscripts), so the whole or expression failed the base
// check as one piece -> null; after the fix top-level `or` splits the operands,
// each resolves recursively and the types unite.
describe('OR-UNION or 表达式类型推导(2026-12-10 用户令)', () => {
  it('两侧同型(int or int)→ 并集去重为 int', async () => {
    const result = await run(
      ['init_funnedl_id = self.funnel_skin or self.funnel_id'], 0, 'init_funnedl_id', null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
    expect(result!.expr).toBe('init_funnedl_id');
  });

  it('两侧异型(EQUIP_TRACK_LIST | FUNNEL_LIST)→ `A | B` 联合', async () => {
    const result = await run(
      ['merged = self.equip_track_list or self.funnel_list'], 0, 'merged', null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FixedArray[EQUIP_INFO] | FUNNEL_LIST');
    expect(result!.expr).toBe('merged');
  });

  it('三元链(a or b or c)→ 全并', async () => {
    const result = await run(
      ['v = self.funnel_skin or self.funnel_id or self.single_attr'], 0, 'v', null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
  });

  it('下标绑定更紧:or 拆分先于下标剥离(self.a or self.matrix[i] → 元素型)', async () => {
    const result = await run(
      ['v = self.equip_track_list or self.matrix[0]'], 0, 'v', null
    );
    expect(result).not.toBeNull();
    // equip_track_list = FixedArray[EQUIP_INFO]; matrix = FixedArray[FixedArray[EQUIP_INFO]] -> [0] strips one layer -> FixedArray[EQUIP_INFO]
    // both arms same type -> union dedupes
    expect(result!.annotation).toBe('FixedArray[EQUIP_INFO]');
  });

  it('外层括号整体包裹((a or b))→ 同样拆分', async () => {
    const result = await run(
      ['init_funnedl_id = (self.funnel_skin or self.funnel_id)'], 0, 'init_funnedl_id', null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
  });

  it('or 只按 AST BinaryExpression 拆(字符串里的 or 永不是拆分点)', async () => {
    // Lezer parses `a or "x or y"` into BinaryExpression{left, 'or', right}
    // with the quoted text a single String token — the inner `or` never
    // becomes a node. The left arm resolves, but the string arm carries no
    // type this face recognizes -> honest null, never a partial union of
    // just the resolvable arm.
    const result = await run(['v = self.funnel_skin or "x or y"'], 0, 'v', null);
    expect(result).toBeNull();
    // `or` inside a subscript belongs to the index expression, not the
    // top-level or-face: the chain goes through subscript peel instead
    // (int is not subscriptable -> null, no or-merge happens)
    const inner = await run(['v = self.funnel_skin[0 or 1]'], 0, 'v', null);
    expect(inner).toBeNull();
  });

  it('一侧未解(unknown)→ 整链诚实 null(不产部分并集)', async () => {
    const result = await run(
      ['v = self.funnel_skin or self.unknown_attr'], 0, 'v', null
    );
    expect(result).toBeNull();
  });

  it('一侧 Any(注解缺失)→ 整并集降级 Any + reason', async () => {
    const result = await run(
      ['v = self.funnel_skin or self.missing_attr'], 0, 'v', null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('Any');
    // the degraded arm carries its own honest reason (type name not registered)
    expect(result!.reason).toBeTruthy();
  });

  it('字面量臂不归本面(self.funnel_skin or 0 → 诚实 null;字面量型在 Rust localReturnType 面)', async () => {
    // this face only resolves def properties / variable chains (the injected
    // locator/annotator); the ast_type_of_expr of a `0` literal belongs to the
    // Rust localReturnType face (which has its own or cases) — this face never
    // fabricates literal types
    const result = await run(
      ['v = self.funnel_skin or 0'], 0, 'v', null
    );
    expect(result).toBeNull();
  });

  it('for 迭代源 or(self.a or self.matrix[0])取元素 → 元素并集', async () => {
    const result = await run(
      ['for x in (self.equip_track_list or self.matrix[0]):', '    pass'], 0, 'x', null
    );
    // equip_track_list element EQUIP_INFO; matrix[0] element EQUIP_INFO -> union EQUIP_INFO
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
  });

  it('dict.get 调用臂与属性臂混并(FUNNEL | int)', async () => {
    const result = await run(
      ['v = self.funnel_list.get(id) or self.funnel_skin'], 0, 'v', null, dictValue
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FUNNEL | int');
  });

  it('or 内变量链臂(x = a or b;a/b 各有写点)→ 全链并', async () => {
    const result = await run(
      ['a = self.funnel_skin', 'b = self.funnel_id', 'v = a or b'], 2, 'v', null
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('int');
  });
});

// TYP-DICTVIEW (2026-12-11): strip `.values()/.keys()/.items()` call layer +
// ValuesView/KeysView/ItemsView iteration element. User case: for equipInfo in
// self.equipPlusList.values(): values() already infers ValuesView[TItemInfo], but
// for-target equipInfo could not infer TItemInfo (takeElement only knew FixedArray/list).
describe('TYP-DICTVIEW dict view 调用与迭代元素', () => {
  it('for x in self.string_map.values() → x: EQUIP_INFO(ValuesView 剥元素)', async () => {
    const result = await run(
      ['for equipInfo in self.string_map.values():', '    pass'], 0, 'equipInfo', null, dictValue
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('EQUIP_INFO');
    expect(result!.kind).toBe('element');
    expect(result!.expr).toBe('equipInfo');
  });

  it('for k in self.string_map.keys() → k: str', async () => {
    const result = await run(
      ['for k in self.string_map.keys():', '    pass'], 0, 'k', null, dictValue
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('str');
  });

  it('for pair in self.string_map.items() → pair: tuple[str, EQUIP_INFO]', async () => {
    const result = await run(
      ['for pair in self.string_map.items():', '    pass'], 0, 'pair', null, dictValue
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('tuple[str, EQUIP_INFO]');
  });

  it('FIXED_DICT 值并的 .values()(TYP-DICTGET 注入面)→ ValuesView[FUNNEL]', async () => {
    const result = await run(
      ['for v in self.funnel_list.values():', '    pass'], 0, 'v', null, dictValue
    );
    expect(result).not.toBeNull();
    expect(result!.annotation).toBe('FUNNEL');
  });

  it('非 view 调用/带参调用不剥离(诚实 null)', async () => {
    const withArgs = await run(
      ['for v in self.string_map.values(1):', '    pass'], 0, 'v', null, dictValue
    );
    expect(withArgs).toBeNull();
    const bare = await run(
      ['v = self.string_map.values'], 0, 'v', null, dictValue
    );
    expect(bare).toBeNull();
  });
});
