#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
solve.py — 把 MNA 方程交给 sympy 解。

输入（stdin，JSON）:
  {
    "equations": ["i_V1 + (v_N1 - v_N2)/R = 0", "v_N1 = uS", ...],
    "unknowns": ["v_N1", "v_N2", ...],
    "domain": "s" | "phasor" | "dc"
  }

输出（stdout，JSON）:
  { "ok": true, "solutions": {"v_N4": "-5*uS"}, "domain": "s", "notes": [...] }

域的处理：
  s       d(x)/dt -> s*x          （默认，动态电路）
  phasor  d(x)/dt -> I*w*x        （正弦稳态）
  dc      d(x)/dt -> 0            （动态元件按稳态处理：C 开路、L 短路由前端负责）

只做代数求解，不做推导。解不出来就如实说，不猜。
"""

import sys
import json
import re

try:
    import sympy as sp
except ImportError:
    print(json.dumps({"ok": False, "error": "没有安装 sympy"}, ensure_ascii=False))
    sys.exit(0)

NAME_RE = re.compile(r"[A-Za-z_\u0391-\u03c9][A-Za-z0-9_]*")
RESERVED = {"d", "dt", "I", "E", "pi", "oo"}


def replace_derivatives(text, mode):
    """把 d(expr)/dt 换成 s*expr / I*w*expr / 0，括号按深度匹配。"""
    out = []
    i = 0
    n = len(text)
    while i < n:
        j = text.find("d(", i)
        if j < 0:
            out.append(text[i:])
            break
        # d 前面如果是标识符字符，说明是别的名字的一部分
        if j > 0 and (text[j - 1].isalnum() or text[j - 1] == "_"):
            out.append(text[i:j + 1])
            i = j + 1
            continue

        depth = 0
        k = j + 1
        while k < n:
            if text[k] == "(":
                depth += 1
            elif text[k] == ")":
                depth -= 1
                if depth == 0:
                    break
            k += 1

        inner = text[j + 2:k]
        rest = text[k + 1:]
        if rest.startswith("/dt"):
            if mode == "phasor":
                rep = "(I*w*(%s))" % inner
            elif mode == "dc":
                rep = "(0)"
            else:
                rep = "(s*(%s))" % inner
            out.append(text[i:j] + rep)
            i = k + 1 + len("/dt")
        else:
            out.append(text[i:k + 1])
            i = k + 1
    return "".join(out)


def split_equation(text):
    """把 'A = B' 拆成 (A, B)；没有等号就当成 'A = 0'。"""
    if "=" in text:
        left, right = text.split("=", 1)
        return left.strip(), right.strip()
    return text.strip(), "0"


def main():
    raw = sys.stdin.buffer.read().decode("utf-8", errors="replace")
    try:
        data = json.loads(raw)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "输入不是合法 JSON: %s" % exc}, ensure_ascii=False))
        return

    mode = data.get("domain", "s")
    equations = data.get("equations") or []
    unknowns = data.get("unknowns") or []
    notes = []

    if not equations or not unknowns:
        print(json.dumps({"ok": False, "error": "方程或未知量为空"}, ensure_ascii=False))
        return

    # 先把微分换掉，再收集符号
    processed = []
    for eq in equations:
        lhs, rhs = split_equation(eq)
        lhs = replace_derivatives(lhs, mode)
        rhs = replace_derivatives(rhs, mode)
        processed.append((lhs, rhs))

    subs = data.get("substitutions") or {}

    names = set()
    for lhs, rhs in processed:
        for part in (lhs, rhs):
            for m in NAME_RE.findall(part):
                names.add(m)
    names -= RESERVED

    local = {}
    for name in sorted(names):
        # 数值参数直接落成常数，让 sympy 在解析阶段就代入
        if name in subs:
            try:
                local[name] = sp.Float(subs[name])
                continue
            except Exception:
                pass
        local[name] = sp.Symbol(name)
    if "w" in local:
        local["w"] = sp.Symbol("w", positive=True)

    parsed = []
    for lhs, rhs in processed:
        try:
            left = sp.sympify(lhs, locals=local)
            right = sp.sympify(rhs, locals=local)
        except Exception as exc:
            notes.append("方程无法解析：%s = %s（%s）" % (lhs, rhs, exc))
            continue
        parsed.append(sp.Eq(left, right))

    if not parsed:
        print(json.dumps({"ok": False, "error": "所有方程都无法解析", "notes": notes}, ensure_ascii=False))
        return

    targets = [local[u] for u in unknowns if u in local]
    missing = [u for u in unknowns if u not in local]
    if missing:
        notes.append("这些未知量在方程里没出现：%s" % "、".join(missing))

    if not targets:
        print(json.dumps({"ok": False, "error": "没有可求解的未知量", "notes": notes}, ensure_ascii=False))
        return

    try:
        sol = sp.solve(parsed, targets, dict=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "求解失败：%s" % exc, "notes": notes}, ensure_ascii=False))
        return

    if not sol:
        print(json.dumps({
            "ok": False,
            "error": "sympy 没解出结果（方程可能是欠定或矛盾）",
            "equationCount": len(parsed),
            "unknownCount": len(targets),
            "notes": notes,
        }, ensure_ascii=False))
        return

    first = sol[0]
    solutions = {}
    for name in unknowns:
        sym = local.get(name)
        if sym is None or sym not in first:
            continue
        value = first[sym]
        try:
            value = sp.simplify(value)
            value = sp.factor(value)
        except Exception:
            pass
        solutions[name] = sp.sstr(value)

    if len(parsed) != len(targets):
        notes.append("方程数 %d 与未知量数 %d 不一致，结果可能不唯一" % (len(parsed), len(targets)))

    print(json.dumps({
        "ok": True,
        "domain": mode,
        "equationCount": len(parsed),
        "unknownCount": len(targets),
        "solutionCount": len(sol),
        "solutions": solutions,
        "notes": notes,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
