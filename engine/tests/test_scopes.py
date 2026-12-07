from diffusion.scopes import scopes_in


def headers(path, src):
    lines = src.split("\n")
    return [(lines[a - 1].strip(), b) for a, b in scopes_in(path, src)]


def test_typescript_scopes_are_declarations_and_callbacks():
    src = """export class A {
  m() {
    return 1;
  }
  handle = () => {
    go();
  };
}
const Row = memo(function Row() {
  useEffect(() => {
    x();
  }, []);
  const n = 1 +
    2;
});
"""
    assert headers("x.tsx", src) == [
        ("export class A {", 8),
        ("m() {", 4),
        ("handle = () => {", 7),
        ("const Row = memo(function Row() {", 15),
        ("useEffect(() => {", 12),
    ]


def test_python_scope_starts_at_def_not_decorator():
    src = "class K:\n    @property\n    def f(self):\n        return 1\n"
    assert headers("x.py", src) == [("class K:", 4), ("def f(self):", 4)]


def test_other_files_fall_back_to_indentation():
    src = "a:\n  b:\n    c: 1\n\n  d: 2\ne: 3\n"
    assert headers("x.yaml", src) == [("a:", 5), ("b:", 3)]
    assert scopes_in("README.md", "- a\n  - b\n") == []
