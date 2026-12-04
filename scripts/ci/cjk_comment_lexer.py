#!/usr/bin/env python3
"""Lexical comment/docstring span extraction for apollo (C++ / Lua / Python)
and for kode (TypeScript / JavaScript, Rust, Go).

One API for the i18n campaign tooling:

    spans = comment_spans(path, src)   # [(start, end, kind), ...]
    has_cjk(text)                      # True when text contains CJK ideographs

kinds: "comment" (// /* */ -- #[[ ]]) or "docstring" (Python docstrings only).

C++: line/ block comments, string and char literals with escapes, raw strings
R"delim(...)delim".  Lua: -- line, --[[...]] / --[=[...]=] blocks, short and
long strings.  Python: tokenize-based; COMMENT tokens plus docstrings (the
first string statement of a module / class / function).
TypeScript/JavaScript: // and /* */ comments, '...'/"..." strings, template
literals with nested ${} expressions (comments inside the expressions count),
regex literals told apart from division by the preceding token.  Rust: //,
nested /* */, "...", r"..." / r#"..."# raw strings, b"..." bytes, char
literals (lifetimes are not literals).  Go: //, /* */, "..." strings, '...'
runes, `...` raw strings.

Strings are NOT spans: Chinese string literals (log / UI / error copy) must
stay byte-identical by campaign rule.
"""
from __future__ import annotations

import io
import re
import sys
import tokenize

# CJK unified ideographs + ext A + compat ideographs
_CJK_RE = re.compile("[㐀-䶿一-鿿豈-﫿]")
ALLOW_MARK = "i18n-allow"

# Source extensions the i18n campaign tools cover. The count-level gate in
# check_no_cjk_comments.py intentionally tracks a narrower set (ts/rs/js/mjs);
# the drain tooling still plans over every language the lexer understands, so
# the coverage list lives here next to the lexer itself.
EXTS = {
    "cpp", "cc", "cxx", "h", "hh", "hpp", "hxx", "inl", "ipp",  # C++
    "lua",
    "py",
    "ts", "tsx", "mts", "cts", "js", "mjs", "cjs",  # TypeScript / JavaScript
    "rs",
    "go",
}
_CODING_RE = re.compile(rb"^[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)", re.MULTILINE)


def _declared_codec(raw: bytes) -> str | None:
    """PEP 263 coding declaration; GBK files can be accidentally valid UTF-8
    once Chinese comments are replaced by ASCII, so honour the declared codec."""
    m = _CODING_RE.search(raw[:4096])
    if not m:
        return None
    name = m.group(1).decode("ascii", errors="replace").lower()
    if name in ("utf-8", "utf8"):
        return "utf-8"
    if name in ("gb2312", "gbk", "gb18030"):
        return "gb18030"
    if name in ("latin-1", "latin1", "iso-8859-1"):
        return "latin-1"
    return None


def read_source(path: str) -> str | None:
    """Read a source file, falling back to gb18030 for legacy-encoded
    files (several vendored KBEngine tools/mirrors are GBK, not UTF-8)."""
    try:
        raw = open(path, "rb").read()
    except OSError as e:
        print(f"error: cannot read {path}: {e}", file=sys.stderr)
        return None
    codec = _declared_codec(raw)
    try:
        return raw.decode(codec) if codec else raw.decode("utf-8")
    except UnicodeDecodeError:
        pass
    try:
        return raw.decode("gb18030")
    except UnicodeDecodeError:
        # latin-1 maps every byte 1:1; used for non-CJK encoding fixtures
        # (e.g. the latin-1 cookie.py corpus file).
        return raw.decode("latin-1")


def has_cjk(text: str) -> bool:
    return bool(_CJK_RE.search(text))


def line_of_offset(src: str, off: int) -> int:
    return src.count("\n", 0, off) + 1


def _cpp_spans(src: str) -> list[tuple[int, int, str]]:
    spans: list[tuple[int, int, str]] = []
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c == "/" and i + 1 < n:
            if src[i + 1] == "/":
                j = i + 2
                while j < n and src[j] != "\n":
                    if src[j] == "\\" and j + 1 < n and src[j + 1] == "\n":
                        j += 2  # line continuation: // comment spills to next line
                        continue
                    j += 1
                spans.append((i, j, "comment"))
                i = j
                continue
            if src[i + 1] == "*":
                j = src.find("*/", i + 2)
                j = n if j < 0 else j + 2
                spans.append((i, j, "comment"))
                i = j
                continue
        if c == '"':
            # C++11 raw string R"delim( ... )delim": the scanner sits on the
            # opening quote, so look back for the R of the prefix (R"/uR"/
            # UR"/u8R"/LR") that is not itself part of a longer identifier.
            p = i - 1
            if p >= 0 and src[p] == "R":
                q = p - 1
                while q >= 0 and src[q] in "uU8L":
                    q -= 1
                if q < 0 or not (src[q].isalnum() or src[q] == "_"):
                    m = re.match(r'"([^()\\ \t\n]*)\(', src[i:])
                    if m:  # raw string R"delim( ... )delim"
                        closer = ')' + m.group(1) + '"'
                        j = src.find(closer, i + m.end())
                        j = n if j < 0 else j + len(closer)
                        i = j
                        continue
            j = i + 1
            while j < n:
                if src[j] == "\\":
                    j += 2
                    continue
                if src[j] == '"' or src[j] == "\n":
                    break
                j += 1
            i = j + 1
            continue
        if c == "'":
            # C++14 digit separator (60'000): the quote between alnum chars is
            # not a char-literal opener; skip one char and keep scanning.
            if i > 0 and i + 1 < n and src[i - 1] in "0123456789ABCDEFabcdef_" and (src[i + 1].isalnum() or src[i + 1] == "_"):
                i += 1
                continue
            j = i + 1
            while j < n:
                if src[j] == "\\":
                    j += 2
                    continue
                if src[j] == "'" or src[j] == "\n":
                    break
                j += 1
            i = j + 1
            continue
        i += 1
    return spans


def _lua_long_level(src: str, i: int) -> int | None:
    """If src[i:] starts a long-bracket open [[ or [=[, return its level."""
    m = re.match(r"\[(=*)\[", src[i:])
    return len(m.group(1)) if m else None


def _lua_spans(src: str) -> list[tuple[int, int, str]]:
    spans: list[tuple[int, int, str]] = []
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c == "-" and src[i + 1 : i + 2] == "-":
            lvl = _lua_long_level(src, i + 2)
            if lvl is not None:  # block comment --[[ ... ]] / --[=[ ... ]=]
                closer = "]" + "=" * lvl + "]"
                j = src.find(closer, i + 2)
                j = n if j < 0 else j + len(closer)
                spans.append((i, j, "comment"))
                i = j
                continue
            j = i + 2
            while j < n and src[j] != "\n":
                j += 1
            spans.append((i, j, "comment"))
            i = j
            continue
        if c == '"' or c == "'":
            j = i + 1
            while j < n:
                if src[j] == "\\":
                    j += 2
                    continue
                if src[j] == c or src[j] == "\n":
                    break
                j += 1
            i = j + 1
            continue
        lvl = _lua_long_level(src, i)
        if lvl is not None:  # long string [[ ... ]] (no preceding --)
            closer = "]" + "=" * lvl + "]"
            j = src.find(closer, i + 1)
            j = n if j < 0 else j + len(closer)
            i = j
            continue
        i += 1
    return spans


def _py_spans(src: str) -> list[tuple[int, int, str]]:
    spans: list[tuple[int, int, str]] = []
    lines = src.splitlines(keepends=True)
    line_starts = [0]
    for line in lines:
        line_starts.append(line_starts[-1] + len(line))

    # Python 3.14 AST col_offset / end_col_offset are UTF-8 BYTE offsets
    # within the line; older versions use character offsets.  tokenize's
    # positions are always character offsets.  Convert both to absolute
    # character offsets so comment/docstring spans are exact on any version.
    def off(pos: tuple[int, int], *, byte_col: bool = False) -> int:
        line, col = pos
        start = line_starts[line - 1]
        if not byte_col:
            return start + col
        raw = lines[line - 1].encode("utf-8")
        return start + len(raw[:col].decode("utf-8", errors="ignore"))

    try:
        for tok in tokenize.generate_tokens(io.StringIO(src).readline):
            if tok.type == tokenize.COMMENT:
                spans.append((off(tok.start), off(tok.end), "comment"))
    except (tokenize.TokenError, IndentationError, TabError, SyntaxError):
        pass
    # Docstrings: authoritative via AST (first string statement of module /
    # class / function). Treated as translatable documentation, not strings.
    try:
        import ast
        import warnings

        with warnings.catch_warnings():
            # vendored py files carry "\d"-style escapes in plain strings; the
            # SyntaxWarning they raise is not this scanner's business
            warnings.simplefilter("ignore", SyntaxWarning)
            tree = ast.parse(src)
        byte_cols = sys.version_info >= (3, 14)
        for node in ast.walk(tree):
            if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                body = node.body
                if (
                    body
                    and isinstance(body[0], ast.Expr)
                    and isinstance(body[0].value, ast.Constant)
                    and isinstance(body[0].value.value, str)
                ):
                    a = body[0]
                    spans.append(
                        (
                            off((a.lineno, a.col_offset), byte_col=byte_cols),
                            off((a.end_lineno, a.end_col_offset), byte_col=byte_cols),
                            "docstring",
                        )
                    )
    except SyntaxError:
        pass
    spans.sort()
    return spans



# Keywords after which a `/` starts a regex literal rather than a division.
_TS_REGEX_KEYWORDS = frozenset(
    "return typeof instanceof in of new delete void throw case do else yield await".split()
)
_TS_IDENT_EXTRA = "_$"


def _ts_spans(src: str) -> list[tuple[int, int, str]]:
    """TypeScript/JavaScript comment spans.

    Two states: code and template text.  `template_stack` holds, for each open
    template literal, either -1 (inside the text) or the brace depth at which
    its ${ expression closes.  A regex literal is recognised when the previous
    significant token allows one (start of file, operator, `(`, `,`, keyword
    such as `return`); after an identifier, a literal or `)`/`]` a `/` is a
    division and is skipped as code.
    """
    spans: list[tuple[int, int, str]] = []
    i, n = 0, len(src)
    regex_ok = True
    template_stack: list[int] = []
    depth = 0
    in_text = False
    while i < n:
        c = src[i]
        if in_text:
            if c == "\\":
                i += 2
            elif c == "`":
                in_text = False
                template_stack.pop()
                i += 1
                regex_ok = False
            elif c == "$" and src.startswith("${", i):
                in_text = False
                template_stack.append(depth)
                i += 2
                regex_ok = True
            else:
                i += 1
            continue
        if c == "/" and src.startswith("//", i):
            j = src.find("\n", i)
            j = n if j < 0 else j
            spans.append((i, j, "comment"))
            i = j
        elif c == "/" and src.startswith("/*", i):
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            spans.append((i, j, "comment"))
            i = j
        elif c in "\"'":
            j = _skip_quoted(src, i, c)
            i = j
            regex_ok = False
        elif c == "`":
            in_text = True
            template_stack.append(-1)
            i += 1
        elif c == "/" and regex_ok:
            i = _skip_regex(src, i)
            regex_ok = False
        elif c == "{":
            depth += 1
            i += 1
            regex_ok = True
        elif c == "}":
            if template_stack and template_stack[-1] == depth:
                template_stack.pop()
                in_text = True
                i += 1
                regex_ok = False
            else:
                depth -= 1
                i += 1
                regex_ok = False
        elif c.isalpha() or c in _TS_IDENT_EXTRA:
            j = i
            while j < n and (src[j].isalnum() or src[j] in _TS_IDENT_EXTRA):
                j += 1
            regex_ok = src[i:j] in _TS_REGEX_KEYWORDS
            i = j
        elif c.isdigit():
            j = i + 1
            while j < n and (src[j].isalnum() or src[j] in "._"):
                j += 1
            i = j
            regex_ok = False
        elif c.isspace():
            i += 1
        else:
            regex_ok = c not in ")]"
            i += 1
    return spans


def _skip_quoted(src: str, i: int, quote: str) -> int:
    """i sits on the opening quote; return the index just past the closer."""
    j = i + 1
    n = len(src)
    while j < n:
        c = src[j]
        if c == "\\":
            j += 2
            continue
        if c == quote or c == "\n":
            return j + 1
        j += 1
    return n


def _skip_regex(src: str, i: int) -> int:
    """i sits on the opening `/` of a regex literal; return the index past it."""
    j = i + 1
    n = len(src)
    in_class = False
    while j < n:
        c = src[j]
        if c == "\\":
            j += 2
            continue
        if c == "\n":
            return j  # not a regex after all; stop at the line end
        if in_class:
            if c == "]":
                in_class = False
        elif c == "[":
            in_class = True
        elif c == "/":
            j += 1
            while j < n and (src[j].isalnum() or src[j] in "_$"):
                j += 1
            return j
        j += 1
    return n


# Rust: raw string prefix r, br, r#"..."# (1..=n hashes); identifiers never
# end right before the quote, so `r"` after an identifier char is not a string.
_RAW_START = re.compile(r'(?:b?r)(#*)"')
_CHAR = re.compile(r"'(?:\\u\{[0-9a-fA-F]{1,6}\}|\\.|[^\\'])'")


def _ident_char(c: str) -> bool:
    return c.isalnum() or c == "_"


def _rust_spans(src: str) -> list[tuple[int, int, str]]:
    spans: list[tuple[int, int, str]] = []
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c == "/" and src.startswith("//", i):
            j = src.find("\n", i)
            j = n if j == -1 else j
            spans.append((i, j, "comment"))
            i = j
        elif c == "/" and src.startswith("/*", i):
            depth, j = 1, i + 2
            while j < n and depth:
                if src.startswith("/*", j):
                    depth += 1
                    j += 2
                elif src.startswith("*/", j):
                    depth -= 1
                    j += 2
                else:
                    j += 1
            spans.append((i, j, "comment"))
            i = j
        elif c in "br" and (i == 0 or not _ident_char(src[i - 1])):
            m = _RAW_START.match(src, i)
            if m:
                closer = '"' + m.group(1)
                j = src.find(closer, m.end())
                j = n if j == -1 else j + len(closer)
                i = j
            elif src.startswith('b"', i):
                i = _skip_quoted(src, i + 1, '"')
            elif src.startswith("b'", i):
                m2 = _CHAR.match(src, i + 1)
                i = m2.end() if m2 else i + 2
            else:
                i += 1
        elif c == '"':
            i = _skip_quoted(src, i, '"')
        elif c == "'":
            m = _CHAR.match(src, i)
            if m:
                i = m.end()  # char literal
            else:
                i += 1  # lifetime ('a, 'static) — not a literal
        else:
            i += 1
    return spans


def _go_spans(src: str) -> list[tuple[int, int, str]]:
    spans: list[tuple[int, int, str]] = []
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c == "/" and src.startswith("//", i):
            j = src.find("\n", i)
            j = n if j == -1 else j
            spans.append((i, j, "comment"))
            i = j
        elif c == "/" and src.startswith("/*", i):
            j = src.find("*/", i + 2)
            j = n if j == -1 else j + 2
            spans.append((i, j, "comment"))
            i = j
        elif c in "\"'":
            i = _skip_quoted(src, i, c)
        elif c == "`":
            j = src.find("`", i + 1)
            i = n if j == -1 else j + 1
        else:
            i += 1
    return spans


_LEXERS = {
    ".cpp": _cpp_spans,
    ".cc": _cpp_spans,
    ".cxx": _cpp_spans,
    ".h": _cpp_spans,
    ".hh": _cpp_spans,
    ".hpp": _cpp_spans,
    ".hxx": _cpp_spans,
    ".inl": _cpp_spans,
    ".ipp": _cpp_spans,
    ".lua": _lua_spans,
    ".py": _py_spans,
    ".ts": _ts_spans,
    ".tsx": _ts_spans,
    ".mts": _ts_spans,
    ".cts": _ts_spans,
    ".js": _ts_spans,
    ".mjs": _ts_spans,
    ".cjs": _ts_spans,
    ".rs": _rust_spans,
    ".go": _go_spans,
}


def comment_spans(path: str, src: str) -> list[tuple[int, int, str]]:
    """[(start, end, kind)] for the given path's language, sorted by start."""
    dot = path.rsplit(".", 1)[-1].lower()
    lexer = _LEXERS.get("." + dot)
    if lexer is None:
        return []
    return lexer(src)


def cjk_comment_spans(path: str, src: str) -> list[tuple[int, int, str]]:
    return [s for s in comment_spans(path, src) if has_cjk(src[s[0] : s[1]])]
