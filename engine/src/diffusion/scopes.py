"""The scopes a file's lines sit in (classes, functions, methods), so the diff can pin their headers while you read
the body, like an editor's sticky scroll.

Tree-sitter for the languages go-to-definition indexes; indentation for everything else.
"""

from __future__ import annotations

from pathlib import PurePosixPath

from tree_sitter import Node

from .symbols import _EXT, _lang

# Nodes that open a scope worth pinning, across the indexed grammars. Their first line is the header.
_SCOPES = frozenset(
    {
        # TypeScript, JavaScript
        "function_declaration",
        "generator_function_declaration",
        "class_declaration",
        "abstract_class_declaration",
        "interface_declaration",
        "enum_declaration",
        "method_definition",
        "internal_module",
        # Python
        "function_definition",
        "class_definition",
        # Go
        "method_declaration",
        "type_declaration",
        # Rust
        "function_item",
        "impl_item",
        "trait_item",
        "struct_item",
        "enum_item",
        "mod_item",
        # C#, Java, Kotlin
        "namespace_declaration",
        "struct_declaration",
        "record_declaration",
        "constructor_declaration",
        "object_declaration",
        "companion_object",
        # C, C++
        "namespace_definition",
        "class_specifier",
        "struct_specifier",
        "union_specifier",
    }
)
# Functions written as values: `const f = () => {…}`, `{ f() {…} }`, `useEffect(() => {…})`, `go func() {…}()`.
_FUNCTION_VALUES = frozenset({"arrow_function", "function_expression", "function", "func_literal"})
_DECLARATIONS = frozenset({"lexical_declaration", "variable_declaration"})
_TOP = frozenset({"program", "export_statement"})
# `{ f: () => {…} }`, and class fields: `handle = () => {…}`.
_FIELDS = frozenset({"pair", "public_field_definition", "field_definition"})

# Prose, where indentation isn't nesting.
_NO_INDENT = frozenset({".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc"})


def scopes_in(path: str, text: str) -> list[tuple[int, int]]:
    """Every scope in `text` that spans more than one line, as 1-based (first, last) line pairs in file order."""
    suffix = PurePosixPath(path).suffix.lower()
    if lang := _EXT.get(suffix):
        _, parser, _ = _lang(lang)
        out: list[tuple[int, int]] = []
        _walk(parser.parse(text.encode()).root_node, out)
        # One scope per header line, the widest: `const f = useMemo(() => {` is the declaration and its callback.
        widest: dict[int, int] = {}
        for first, last in out:
            widest[first] = max(last, widest.get(first, 0))
        return sorted(widest.items())
    if suffix in _NO_INDENT:
        return []
    return _by_indent(text)


def _walk(node: Node, out: list[tuple[int, int]]) -> None:
    for child in node.named_children:
        first, last = child.start_point.row, child.end_point.row
        if last == first:
            continue  # nothing on one line holds a scope
        if _opens(child):
            out.append((first + 1, last + 1))
        _walk(child, out)


def _opens(node: Node) -> bool:
    if node.type in _SCOPES:
        return True
    parent = node.parent
    if node.type in _FUNCTION_VALUES:
        # Its declaration already pins the line: `const f = () => {` or `f: function () {`.
        return parent is not None and parent.type == "arguments"
    if node.type in _DECLARATIONS:
        # Module-level constants (`const routes = {…}`) and functions held in variables, at any depth.
        if parent is not None and parent.type in _TOP:
            return True
        return any(
            d.type == "variable_declarator"
            and (v := d.child_by_field_name("value")) is not None
            and _holds_function(v)
            for d in node.named_children
        )
    if node.type in _FIELDS:
        v = node.child_by_field_name("value")
        return v is not None and v.type in _FUNCTION_VALUES
    return False


def _holds_function(value: Node) -> bool:
    """`() => {…}`, or one wrapped in a call: `memo(function Row() {…})`, `useCallback(() => {…}, [])`."""
    if value.type in _FUNCTION_VALUES:
        return True
    if value.type == "call_expression" and (args := value.child_by_field_name("arguments")):
        return any(a.type in _FUNCTION_VALUES for a in args.named_children)
    return False


def _by_indent(text: str) -> list[tuple[int, int]]:
    """A line opens a scope when the next non-blank line is indented further; it runs to the last line indented
    further than it."""
    lines = text.split("\n")
    depth = [len(s) - len(s.lstrip()) if s.strip() else -1 for s in lines]
    out: list[tuple[int, int]] = []
    open_: list[int] = []  # indices of lines whose scope hasn't closed yet
    last_text = -1
    for i, d in enumerate(depth):
        if d < 0:
            continue
        while open_ and depth[open_[-1]] >= d:
            start = open_.pop()
            if last_text > start:
                out.append((start + 1, last_text + 1))
        open_.append(i)
        last_text = i
    while open_:
        start = open_.pop()
        if last_text > start:
            out.append((start + 1, last_text + 1))
    return sorted(out)
