# 游戏文本本地化

由于不同项目的语言表名、语言 ID、字段和常量模块约定不同，本功能默认关闭。扩展不会根据 VS Code 界面语言推断游戏语言。

## 默认行为

- `kbengine.localization.enabled` 默认 `false`，本地化查询关闭。
- 启用后 `inlayHints` 和 `hover` 默认开启。
- 表名、ID 列、语言映射、当前语言、回退列表、常量模块白名单和调用绑定默认为空。
- 当前语言为空或调用绑定为空时不显示本地化行内提示。
- 切换游戏语言会刷新提示；不会改变扩展界面语言，也不会重启引擎索引或 Pyrefly。

## 设置示例

以下是可运行的配置格式示例，表名和字段名为示意值。请替换为你游戏中的实际名字。仓库内的 KBEngine demo 没有国际化表，因此这些值不是 KBEngine 默认值。

此示例中，白名单模块定义语言常量，语言表含有相同类型的 ID：

```python
# scripts/game/i18n_ids.py
ERR_INVALID_TARGET = 10001
```

```python
# scripts/data/game_text.py
GAME_TEXT = {
    0: {"id": 10001, "englishText": "Invalid target", "chineseText": "目标无效"},
}
```

```python
# 假设 sendError 是你在 callBindings 中配置的游戏 API：
sendError(ERR_INVALID_TARGET)
```

```json
{
  "kbengine.localization.enabled": true,
  "kbengine.localization.inlayHints": true,
  "kbengine.localization.hover": true,
  "kbengine.localization.tableName": "GAME_TEXT",
  "kbengine.localization.idColumn": "id",
  "kbengine.localization.languages": [
    { "id": "en", "column": "englishText" },
    { "id": "zh-CN", "column": "chineseText" }
  ],
  "kbengine.localization.selectedLanguageId": "zh-CN",
  "kbengine.localization.fallbackLanguageIds": ["en"],
  "kbengine.localization.constantModules": ["scripts/game/i18n_ids.py"],
  "kbengine.localization.callBindings": [
    { "functionName": "sendError", "argumentIndex": 0 }
  ]
}
```

语言表必须是可静态索引的 Python 模块顶层字典；配置的 ID 列和语言列必须存在且没有歧义。`constantModules` 是相对工作区根目录的文件白名单。`callBindings` 将提示限定到指定函数、可选接收者及参数位置。实例方法可以设置接收者，例如 `"self"`。

语言 ID 可使用字符串或数字，查询会保留其类型。回退语言按列表顺序尝试。扩展不会执行动态文本；项目配置不完整或数据有歧义时不会猜译文。

## 设置键来源

设置键和默认值定义在 `package.json`；英文与简体中文说明分别在 `package.nls.json` 和 `package.nls.zh-cn.json`。
