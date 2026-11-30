// tests/conformance/imports.ts
// Python AST-based module and dynamic-import audit for the vendored script's
// import allowlist (design §11, M13). Parses the source with Python's own
// `ast.parse` so line continuations, multi-line imports, exec/eval/compile,
// __import__, builtins/__builtins__, reflective namespace/frame/descriptor
// introspection, sys.modules access, and dynamic getattr() tricks cannot
// bypass the allowlist.

import { execFileSync } from "node:child_process"
import { scriptEnv } from "../../src/sources/local"

export type ImportAuditResult = {
  imports: string[]
  violations: string[]
}

const IMPORT_AUDIT_PY = `
import ast, json, sys

src = sys.stdin.read()
tree = ast.parse(src)
parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}

imports = []
violations = []

FORBIDDEN_NAMES = {
    "__import__",
    "__builtins__",
    "builtins",
    "importlib",
    "exec",
    "eval",
    "compile",
    "globals",
    "locals",
    "vars",
    "breakpoint",
    "__build_class__",
}
FORBIDDEN_ATTRS = {
    "__import__",
    "__builtins__",
    "__loader__",
    "__spec__",
    "__subclasses__",
    "__globals__",
    "__dict__",
    "__class__",
    "__bases__",
    "__mro__",
    "__code__",
    "__closure__",
    "__getattr__",
    "__getattribute__",
}
DANGEROUS_GETATTR_TARGETS = {"__builtins__", "builtins", "importlib", "sys"}
DANGEROUS_GETATTR_ATTRS = {
    "__import__",
    "__builtins__",
    "__loader__",
    "__spec__",
    "__subclasses__",
    "__globals__",
    "__dict__",
    "__class__",
    "__bases__",
    "__mro__",
    "__code__",
    "__closure__",
    "__getattr__",
    "__getattribute__",
    "exec",
    "eval",
    "compile",
    "import_module",
    "modules",
}

# The one non-literal getattr shape the audit accepts: a plain class-method
# proxy wrapper whose sole body statement is \`return getattr(self.<attr>, name)\`
# (vendored 0.7.13's bounded redirect file wrapper). Everything else must use a
# literal attribute name or is a violation.
def is_proxy_delegation(node):
    if (
        len(node.args) != 2
        or bool(node.keywords)
        or any(isinstance(a, ast.Starred) for a in node.args)
    ):
        return False
    ret = parents.get(node)
    if not (isinstance(ret, ast.Return) and ret.value is node):
        return False
    # Stop the ancestor walk at the first enclosing scope boundary so nested
    # defs/lambdas/classes inside __getattr__ can never inherit the exemption.
    cur = node
    enclosing = None
    while cur in parents:
        cur = parents[cur]
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            enclosing = cur
            break
    if not (
        isinstance(enclosing, ast.FunctionDef)
        and enclosing.name == "__getattr__"
        and not enclosing.decorator_list
        and len(enclosing.body) == 1
        and enclosing.body[0] is ret
    ):
        return False
    cls = parents.get(enclosing)
    if not (isinstance(cls, ast.ClassDef) and enclosing in cls.body):
        return False
    args = enclosing.args
    if (
        len(args.args) != 2
        or args.posonlyargs
        or args.kwonlyargs
        or args.vararg is not None
        or args.kwarg is not None
        or args.defaults
        or args.kw_defaults
    ):
        return False
    self_param, name_param = args.args[0].arg, args.args[1].arg
    target, attr_arg = node.args[0], node.args[1]
    return (
        isinstance(target, ast.Attribute)
        and isinstance(target.value, ast.Name)
        and target.value.id == self_param
        and target.attr not in FORBIDDEN_ATTRS
        and isinstance(attr_arg, ast.Name)
        and attr_arg.id == name_param
    )

def walk_order(node):
    yield node
    for child in ast.iter_child_nodes(node):
        yield from walk_order(child)

# Pre-pass: track every binding that aliases the stdlib sys module.
sys_aliases = {"sys"}
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        for alias in node.names:
            if alias.name == "sys":
                sys_aliases.add(alias.asname or "sys")

for node in walk_order(tree):
    if isinstance(node, ast.Import):
        for alias in node.names:
            imports.append(alias.name)
            root = alias.name.split(".")[0]
            if root in ("importlib", "builtins"):
                violations.append(f"line {node.lineno}: forbidden import {alias.name}")
    elif isinstance(node, ast.ImportFrom):
        if node.level > 0:
            mod = "." * node.level + (node.module or "")
            imports.append(mod)
            violations.append(f"line {node.lineno}: relative import {mod}")
        elif node.module:
            imports.append(node.module)
            root = node.module.split(".")[0]
            if root in ("importlib", "builtins"):
                violations.append(f"line {node.lineno}: forbidden from-import {node.module}")
            elif node.module == "sys":
                for alias in node.names:
                    if alias.name in ("modules", "*"):
                        violations.append(f"line {node.lineno}: forbidden from sys import {alias.name}")
    elif isinstance(node, ast.Name):
        if node.id in FORBIDDEN_NAMES:
            violations.append(f"line {node.lineno}: forbidden identifier {node.id}")
        elif node.id == "getattr":
            parent = parents.get(node)
            if not (isinstance(parent, ast.Call) and parent.func is node):
                violations.append(f"line {node.lineno}: bare getattr reference (must be called directly)")
        elif node.id in sys_aliases:
            parent = parents.get(node)
            if not (isinstance(parent, ast.Attribute) and parent.value is node):
                violations.append(f"line {node.lineno}: bare sys reference ({node.id}) outside attribute access")
    elif isinstance(node, ast.Attribute):
        if node.attr in FORBIDDEN_ATTRS:
            violations.append(f"line {node.lineno}: forbidden attribute .{node.attr}")
        elif (
            node.attr == "modules"
            and isinstance(node.value, ast.Name)
            and node.value.id in sys_aliases
        ):
            violations.append(f"line {node.lineno}: forbidden {node.value.id}.modules access")
    elif isinstance(node, ast.Call):
        if isinstance(node.func, ast.Name) and node.func.id == "getattr":
            if (
                len(node.args) < 2
                or any(isinstance(a, ast.Starred) for a in node.args)
                or bool(node.keywords)
            ):
                violations.append(f"line {node.lineno}: getattr with dynamic arguments")
                continue
            target, attr_arg = node.args[0], node.args[1]
            if isinstance(target, ast.Name) and (
                target.id in DANGEROUS_GETATTR_TARGETS or target.id in sys_aliases
            ):
                violations.append(f"line {node.lineno}: getattr on {target.id}")
            elif (
                isinstance(target, ast.Call)
                and isinstance(target.func, ast.Name)
                and target.func.id in ("globals", "locals", "vars")
            ):
                violations.append(f"line {node.lineno}: getattr on {target.func.id}()")
            proxy_delegation = is_proxy_delegation(node)
            if not (isinstance(attr_arg, ast.Constant) and isinstance(attr_arg.value, str)) and not proxy_delegation:
                violations.append(f"line {node.lineno}: getattr with non-literal attribute name")
            elif isinstance(attr_arg, ast.Constant) and attr_arg.value in DANGEROUS_GETATTR_ATTRS:
                violations.append(f"line {node.lineno}: getattr for forbidden attribute {attr_arg.value!r}")

print(json.dumps({"imports": imports, "violations": violations}))
`

export function auditPythonImports(source: string): ImportAuditResult {
  const stdout = execFileSync("python3", ["-I", "-B", "-c", IMPORT_AUDIT_PY], {
    input: source,
    encoding: "utf8",
    env: scriptEnv(),
  })
  return JSON.parse(stdout) as ImportAuditResult
}

// Every module a Python source imports, in source order.
export function importedModules(source: string): string[] {
  return auditPythonImports(source).imports
}

// Dynamic import and reflective-execution sites that could bypass the allowlist.
export function dynamicImportSites(source: string): string[] {
  return auditPythonImports(source).violations
}
