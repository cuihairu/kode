# KTYPE-11 管理器绑定证据与阻塞项

日期：2026-12-16  
基线：用户指定的 KBEngine demo fixture（`tests/fixtures/kbengine-demo-assets`）

## 已检查样例

在 `scripts/**/*.py` 中检索 `config.getXxx(...)`、`config[...]`、`config.<attribute>` 和 config 导入：

| 位置 | 实际代码形态 | 能验证的内容 |
| --- | --- | --- |
| `scripts/base/Avatar.py:47` | `from config.GameTables import GAME_GLOBAL` | 配置表模块的直接导入 |
| `scripts/base/Avatar.py:2366,2369` | `GAME_GLOBAL["xpPerKill"]` / `GAME_GLOBAL["levelUpStep"]` | 字典表下标访问 |
| `scripts/cell/Monster.py:10` | `from config.GameTables import GAME_GLOBAL` | 同一表的另一业务模块导入 |
| `scripts/cell/Monster.py:104-106,129` | `GAME_GLOBAL["goldPerKill"]` 等 | 字典表键访问 |

仓库搜索没有找到配置管理器对象的 `get`、下标或属性调用，也没有一个同名但无关的对象可作为负例。该 fixture 覆盖的是 KTYPE-07/08 的字典表与 TypedDict 车道，不是 TODO 所指 CFG-GETCHAIN-003 管理器车道。

## 为什么不从现有声明推断绑定

`kbengine.configData.schemas` 的生成器只把设置键 `manager` 写成 `config_gen.pyi` 的模块级绑定；设置本身不提供业务模块、import 语句或变量身份。仅按名字把声明接到所有叫 `config` 的表达式，正好会误伤同名无关对象。因此当前证据不足以证明生产绑定关系，不能勾记 KTYPE-11。

## 完成所需输入

请提供脱敏的一组最小样例：业务模块的 import 行、管理器调用的 `get`/下标/属性各一例（如适用）、对应的配置表或声明，以及一个同名无关对象示例。路径和业务数据可替换；保留模块结构和符号名关系即可。得到样例后再实现确切 import 绑定并添加正反例测试。
