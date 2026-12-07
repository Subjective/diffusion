"""Where names are defined in the PR head, for go-to-definition in the diff.

Search-based, like GitHub's code navigation: tree-sitter finds definitions in every tracked file, and a lookup
ranks the ones with a matching name by how close they are to the file the name was clicked in. No type
information, so overloaded names come back as several candidates.
"""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from functools import cache
from pathlib import Path, PurePosixPath

import tree_sitter_c
import tree_sitter_c_sharp
import tree_sitter_cpp
import tree_sitter_go
import tree_sitter_java
import tree_sitter_javascript
import tree_sitter_kotlin
import tree_sitter_python
import tree_sitter_rust
import tree_sitter_typescript
from tree_sitter import Language, Parser, Query, QueryCursor

from .repo import RepoError, git

MAX_FILE_BYTES = 512_000
MAX_FILES = 30_000
MAX_SNIPPET_LINES = 80
MAX_REFERENCES = 300

_TS_COMMON = """
(function_declaration name: (identifier) @name) @def
(generator_function_declaration name: (identifier) @name) @def
(method_definition name: (property_identifier) @name) @def
(lexical_declaration (variable_declarator name: (identifier) @name)) @def
(variable_declaration (variable_declarator name: (identifier) @name)) @def
(pair key: (property_identifier) @name value: [(arrow_function) (function_expression)]) @def
"""
_TS = (
    _TS_COMMON
    + """
(class_declaration name: (type_identifier) @name) @def
(abstract_class_declaration name: (type_identifier) @name) @def
(interface_declaration name: (type_identifier) @name) @def
(type_alias_declaration name: (type_identifier) @name) @def
(enum_declaration name: (identifier) @name) @def
(function_signature name: (identifier) @name) @def
(public_field_definition name: (property_identifier) @name) @def
(property_signature name: (property_identifier) @name) @def
(method_signature name: (property_identifier) @name) @def
"""
)
_JS = (
    _TS_COMMON
    + """
(class_declaration name: (identifier) @name) @def
(field_definition property: (property_identifier) @name) @def
"""
)
_PY = """
(function_definition name: (identifier) @name) @def
(class_definition name: (identifier) @name) @def
(module (expression_statement (assignment left: (identifier) @name)) @def)
(class_definition body: (block (expression_statement (assignment left: (identifier) @name)) @def))
"""
_GO = """
(function_declaration name: (identifier) @name) @def
(method_declaration name: (field_identifier) @name) @def
(type_spec name: (type_identifier) @name) @def
(const_spec name: (identifier) @name) @def
(var_spec name: (identifier) @name) @def
"""
_RS = """
(function_item name: (identifier) @name) @def
(function_signature_item name: (identifier) @name) @def
(struct_item name: (type_identifier) @name) @def
(enum_item name: (type_identifier) @name) @def
(trait_item name: (type_identifier) @name) @def
(type_item name: (type_identifier) @name) @def
(const_item name: (identifier) @name) @def
(static_item name: (identifier) @name) @def
(mod_item name: (identifier) @name) @def
(macro_definition name: (identifier) @name) @def
"""
_CS = """
(class_declaration name: (identifier) @name) @def
(interface_declaration name: (identifier) @name) @def
(struct_declaration name: (identifier) @name) @def
(record_declaration name: (identifier) @name) @def
(enum_declaration name: (identifier) @name) @def
(delegate_declaration name: (identifier) @name) @def
(method_declaration name: (identifier) @name) @def
(constructor_declaration name: (identifier) @name) @def
(property_declaration name: (identifier) @name) @def
(field_declaration (variable_declaration (variable_declarator name: (identifier) @name))) @def
(event_field_declaration (variable_declaration (variable_declarator name: (identifier) @name))) @def
(enum_member_declaration name: (identifier) @name) @def
"""
_JAVA = """
(class_declaration name: (identifier) @name) @def
(interface_declaration name: (identifier) @name) @def
(record_declaration name: (identifier) @name) @def
(enum_declaration name: (identifier) @name) @def
(annotation_type_declaration name: (identifier) @name) @def
(method_declaration name: (identifier) @name) @def
(constructor_declaration name: (identifier) @name) @def
(field_declaration declarator: (variable_declarator name: (identifier) @name)) @def
(enum_constant name: (identifier) @name) @def
"""
_KT = """
(class_declaration name: (identifier) @name) @def
(object_declaration name: (identifier) @name) @def
(function_declaration name: (identifier) @name) @def
(property_declaration (variable_declaration (identifier) @name)) @def
(type_alias type: (identifier) @name) @def
"""
# Definitions only: a prototype or a `struct S` without a body is a reference.
_C_COMMON = """
(function_definition declarator: (function_declarator declarator: (identifier) @name)) @def
(function_definition declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @name))) @def
(struct_specifier name: (type_identifier) @name body: (_)) @def
(union_specifier name: (type_identifier) @name body: (_)) @def
(enum_specifier name: (type_identifier) @name body: (_)) @def
(enumerator name: (identifier) @name) @def
(type_definition declarator: (type_identifier) @name) @def
(preproc_def name: (identifier) @name) @def
(preproc_function_def name: (identifier) @name) @def
(translation_unit (declaration declarator: (init_declarator declarator: (identifier) @name)) @def)
"""
_C = _C_COMMON
_CPP = (
    _C_COMMON
    + """
(class_specifier name: (type_identifier) @name body: (_)) @def
(function_definition declarator: (function_declarator declarator: (qualified_identifier name: (identifier) @name))) @def
(function_definition declarator: (function_declarator declarator: (field_identifier) @name)) @def
(field_declaration declarator: (function_declarator declarator: (field_identifier) @name)) @def
(field_declaration declarator: (field_identifier) @name) @def
(alias_declaration name: (type_identifier) @name) @def
"""
)

_LANGS = {
    "typescript": (tree_sitter_typescript.language_typescript, _TS),
    "tsx": (tree_sitter_typescript.language_tsx, _TS),
    "javascript": (tree_sitter_javascript.language, _JS),
    "python": (tree_sitter_python.language, _PY),
    "go": (tree_sitter_go.language, _GO),
    "rust": (tree_sitter_rust.language, _RS),
    "csharp": (tree_sitter_c_sharp.language, _CS),
    "java": (tree_sitter_java.language, _JAVA),
    "kotlin": (tree_sitter_kotlin.language, _KT),
    "c": (tree_sitter_c.language, _C),
    "cpp": (tree_sitter_cpp.language, _CPP),
}
_EXT = {
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".py": "python",
    ".pyi": "python",
    ".go": "go",
    ".rs": "rust",
    ".cs": "csharp",
    ".java": "java",
    ".kt": "kotlin",
    ".kts": "kotlin",
    ".c": "c",
    # Headers are often C++; its grammar reads C headers too.
    ".h": "cpp",
    ".cc": "cpp",
    ".cpp": "cpp",
    ".cxx": "cpp",
    ".hh": "cpp",
    ".hpp": "cpp",
    ".hxx": "cpp",
}
# Languages that can name each other's definitions; a name clicked in one doesn't resolve into another.
_FAMILY = {
    "typescript": "js",
    "tsx": "js",
    "javascript": "js",
    "python": "py",
    "go": "go",
    "rust": "rs",
    "csharp": "cs",
    "java": "jvm",
    "kotlin": "jvm",
    "c": "c",
    "cpp": "c",
}


def _family(path: str) -> str | None:
    lang = _EXT.get(PurePosixPath(path).suffix)
    return _FAMILY[lang] if lang else None


# Extensions an import specifier may leave off.
_MODULE_EXT = re.compile(
    r"(\.d)?\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|cs|java|kts?|c|h|cc|cpp|cxx|hh|hpp|hxx)$"
)
NAME = re.compile(r"^[A-Za-z_$][\w$]*$")


@cache
def _lang(name: str) -> tuple[Language, Parser, Query]:
    # Keep the Language referenced alongside the Parser and Query built from it.
    fn, src = _LANGS[name]
    lang = Language(fn())
    return lang, Parser(lang), Query(lang, src)


@dataclass(frozen=True)
class Definition:
    path: str
    line: int  # 1-based
    end: int


@dataclass(frozen=True)
class Reference:
    path: str
    line: int  # 1-based
    col: int  # 1-based, in bytes
    text: str


# A line that is only a comment: `// x`, `# x`, ` * x`, `/* x`, `-- x`.
_COMMENT = re.compile(r"^\s*(//|#(?!\s*include)|\*|/\*|--)")


def definitions_in(path: str, source: bytes) -> list[tuple[str, Definition]]:
    lang = _EXT.get(PurePosixPath(path).suffix)
    if not lang:
        return []
    _, parser, query = _lang(lang)
    tree = parser.parse(source)
    out = []
    for _, caps in QueryCursor(query).matches(tree.root_node):
        names, defs = caps.get("name"), caps.get("def")
        if not names or not defs:
            continue
        n, d = names[0], defs[0]
        name = source[n.start_byte : n.end_byte].decode(errors="replace")
        out.append((name, Definition(path, d.start_point.row + 1, d.end_point.row + 1)))
    return out


_JS_SCOPES = {
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "arrow_function",
    "method_definition",
    "class_declaration",
    "abstract_class_declaration",
    "interface_declaration",
    "enum_declaration",
    "internal_module",
}
_C_SCOPES = {"function_definition", "struct_specifier", "union_specifier", "enum_specifier"}
# Nodes that open a scope worth pinning while its body scrolls by: declarations, and in JS/TS the callbacks
# (`describe(…, () => {`, `useEffect(() => {`) that hold most of a file's code.
_SCOPES: dict[str, set[str]] = {
    "typescript": _JS_SCOPES,
    "tsx": _JS_SCOPES,
    "javascript": _JS_SCOPES,
    "python": {"function_definition", "class_definition"},
    "go": {"function_declaration", "method_declaration", "type_declaration", "func_literal"},
    "rust": {"function_item", "impl_item", "trait_item", "struct_item", "enum_item", "mod_item"},
    "csharp": {
        "namespace_declaration",
        "class_declaration",
        "interface_declaration",
        "struct_declaration",
        "record_declaration",
        "enum_declaration",
        "method_declaration",
        "constructor_declaration",
        "property_declaration",
        "local_function_statement",
    },
    "java": {
        "class_declaration",
        "interface_declaration",
        "record_declaration",
        "enum_declaration",
        "method_declaration",
        "constructor_declaration",
    },
    "kotlin": {"class_declaration", "object_declaration", "companion_object", "function_declaration"},
    "c": _C_SCOPES,
    "cpp": _C_SCOPES | {"class_specifier", "namespace_definition", "lambda_expression"},
}


@dataclass(frozen=True)
class Scope:
    line: int  # 1-based, the line that opens it
    end: int
    text: str  # that line


def scopes_in(path: str, source: bytes) -> list[Scope]:
    """Functions, classes and the like that span more than one line, outermost first, for pinning their first
    line while their body scrolls by; for other languages, indented blocks. Scopes opening on the same line count
    once, as the widest."""
    suffix = PurePosixPath(path).suffix.lower()
    lang = _EXT.get(suffix)
    if len(source) > MAX_FILE_BYTES or (not lang and suffix in _PROSE):
        return []
    lines = source.decode(errors="replace").splitlines()
    by_line: dict[int, int] = {}
    if not lang:
        for s, e in _by_indent(lines):
            by_line[s] = max(e, by_line.get(s, -1))
    else:
        kinds = _SCOPES[lang]
        _, parser, _ = _lang(lang)
        stack = [parser.parse(source).root_node]
        while stack:
            n = stack.pop()
            start, end = n.start_point.row, n.end_point.row
            if end <= start:
                continue
            if n.type in kinds and end > by_line.get(start, -1):
                by_line[start] = end
            stack.extend(n.children)
    return [
        Scope(s + 1, e + 1, lines[s].rstrip() if s < len(lines) else "") for s, e in sorted(by_line.items())
    ]


# Prose wraps and nests lists by indentation without opening scopes.
_PROSE = frozenset({".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc"})


def _by_indent(lines: list[str]) -> list[tuple[int, int]]:
    """For languages without a grammar (YAML, TOML, shell, …), as editors do: a line opens a scope when the next
    non-blank line is indented further, and it runs to the last line indented further than it. 0-based rows."""
    depth = [len(s) - len(s.lstrip()) if s.strip() else -1 for s in lines]
    out: list[tuple[int, int]] = []
    open_: list[int] = []  # lines whose scope hasn't closed yet
    last = -1  # the last non-blank line so far
    for i, d in enumerate([*depth, 0]):  # a sentinel closes what's still open
        if d < 0:
            continue
        while open_ and depth[open_[-1]] >= d:
            start = open_.pop()
            if last > start:
                out.append((start, last))
        open_.append(i)
        last = i
    return out


class SymbolIndex:
    """Definitions in every tracked source file of a checkout, by name."""

    def __init__(self, root: Path):
        self.root = root
        self.by_name: dict[str, list[Definition]] = defaultdict(list)
        files = [f for f in git("ls-files", "-z", cwd=root).split("\0") if PurePosixPath(f).suffix in _EXT]
        self.files = set(files)
        for rel in files[:MAX_FILES]:
            p = root / rel
            try:
                if p.stat().st_size > MAX_FILE_BYTES:
                    continue
                source = p.read_bytes()
            except OSError:
                continue
            for name, d in definitions_in(rel, source):
                # `typedef struct S {…} S;` defines S twice on one line.
                if not any(o.path == d.path and o.line == d.line for o in self.by_name[name][-2:]):
                    self.by_name[name].append(d)

    def lookup(self, name: str, from_path: str, limit: int = 8) -> list[Definition]:
        """Definitions of `name`, nearest to `from_path` first: same file, files it imports, same directory, then
        a file named after it.

        From a source file, only definitions in its own language family count (a Python `from` isn't a
        TypeScript variable); from anything else (docs, config), any language does."""
        found = self.by_name.get(name, [])
        if fam := _family(from_path):
            found = [d for d in found if _family(d.path) == fam]
        if not found:
            return []
        return sorted(found, key=self._ranker(name, from_path))[:limit]

    def references(self, name: str, from_path: str, limit: int = MAX_REFERENCES) -> list[Reference]:
        """Lines that use `name`, ranked like `lookup`: whole-word matches outside its definitions and comments.

        Search-based like `lookup`, so a different thing with the same name counts too."""
        fam = _family(from_path)
        exts = [e for e, lang in _EXT.items() if not fam or _FAMILY[lang] == fam]
        try:
            out = git(
                "grep",
                "-z",
                "-n",
                "--column",
                "-w",
                "-I",
                "-F",
                "-e",
                name,
                "--",
                *[f"*{e}" for e in exts],
                cwd=self.root,
            )
        except RepoError:  # no matches
            return []
        defs = {(d.path, d.line) for d in self.by_name.get(name, [])}
        refs = []
        for row in out.splitlines():
            path, line, col, text = row.split("\0", 3)
            if (path, int(line)) in defs or _COMMENT.match(text):
                continue
            refs.append(Reference(path, int(line), int(col), text.rstrip()[:400]))
        rank = self._ranker(name, from_path)
        return sorted(refs, key=lambda r: rank(Definition(r.path, r.line, r.line)))[:limit]

    def _ranker(self, name: str, from_path: str):
        imported = _imports(self.root, from_path)
        here = PurePosixPath(from_path).parent

        def rank(d: Definition) -> tuple:
            mod = _MODULE_EXT.sub("", d.path)
            mod = mod.removesuffix("/index").removesuffix("/__init__")
            near = (
                0 if d.path == from_path
                else 1 if any(mod == i or mod.endswith(f"/{i}") for i in imported)
                else 2 if PurePosixPath(d.path).parent == here
                else 3
            )  # fmt: skip
            test = bool(re.search(r"(^|/)(tests?|__tests__)/|[._-]test\.|_test\.|/test_", d.path))
            # Java, Kotlin and C# name a file after its main type: `Request` lives in Request.kt.
            named = PurePosixPath(d.path).stem == name
            return (near, test, not named, len(d.path), d.path, d.line)

        return rank

    def around(self, path: str, line: int, end: int, context: int) -> tuple[int, str]:
        """Lines `line`..`end` of an indexed file with `context` lines either side, and the first one's number."""
        if path not in self.files:
            raise KeyError(path)
        lines = (self.root / path).read_text(errors="replace").splitlines()
        first = max(1, line - context)
        last = min(len(lines), max(min(end, line + MAX_SNIPPET_LINES), line + 2 * context))
        return first, "\n".join(lines[first - 1 : last])

    def snippet(self, d: Definition) -> str:
        lines = (self.root / d.path).read_text(errors="replace").splitlines()
        return "\n".join(lines[d.line - 1 : min(d.end, d.line - 1 + MAX_SNIPPET_LINES)])


_SPEC = re.compile(r"""(?:from\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"])""")
_PY_FROM = re.compile(r"^\s*from\s+([.\w]+)\s+import\b|^\s*import\s+([\w.]+)", re.M)
_JVM_IMPORT = re.compile(r"^\s*import\s+(?:static\s+)?([\w.]+)", re.M)
_INCLUDE = re.compile(r'^\s*#\s*include\s+"([^"]+)"', re.M)


def _imports(root: Path, from_path: str) -> list[str]:
    """Module paths `from_path` imports, as repo-relative paths without extension where they can be resolved."""
    try:
        text = (root / from_path).read_text(errors="replace")
    except OSError:
        return []
    here = PurePosixPath(from_path).parent
    out: list[str] = []
    for m in _SPEC.finditer(text):
        spec = next(g for g in m.groups() if g)
        out.append(_resolve(here, spec) if spec.startswith(".") else spec)
    if from_path.endswith((".py", ".pyi")):
        for m in _PY_FROM.finditer(text):
            spec = m.group(1) or m.group(2)
            dots = len(spec) - len(spec.lstrip("."))
            rest = spec[dots:].replace(".", "/")
            if dots:
                base = here
                for _ in range(dots - 1):
                    base = base.parent
                out.append(str(base / rest) if rest else str(base))
            else:
                out.append(rest)
    lang = _EXT.get(PurePosixPath(from_path).suffix)
    if lang in ("java", "kotlin"):
        out += [m.group(1).replace(".", "/") for m in _JVM_IMPORT.finditer(text)]
    if lang in ("c", "cpp"):
        for m in _INCLUDE.finditer(text):
            out += [_resolve(here, m.group(1)), m.group(1)]
    return [_MODULE_EXT.sub("", o) for o in out if o]


def _resolve(here: PurePosixPath, spec: str) -> str:
    parts: list[str] = list(here.parts) if str(here) != "." else []
    for seg in spec.split("/"):
        if seg == "..":
            if parts:
                parts.pop()
        elif seg not in ("", "."):
            parts.append(seg)
    return "/".join(parts)
