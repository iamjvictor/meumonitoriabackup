"""Clean model LaTeX and compare two readings of the same formula by content, not by formatting."""
from __future__ import annotations

import re
import unicodedata

_TOKEN = re.compile(r"\\[a-zA-Z]+\*?|\\.|\S", re.DOTALL)
_FONT = {"text", "textrm", "textit", "textbf", "textnormal", "mathrm", "mathit", "mathbf", "mathsf", "mathnormal",
         "boldsymbol", "bm", "mbox", "operatorname", "rm", "bf", "it"}
_IGNORED = {"left", "right", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr", "displaystyle", "textstyle", "limits",
            "nolimits", "quad", "qquad", "hfill", "hfil", "space", "thinspace", "nonumber", "notag"}
_ALIAS = {"dfrac": "frac", "tfrac": "frac", "longrightarrow": "→", "rightarrow": "→", "to": "→", "rightleftharpoons": "⇌",
          "leftrightharpoons": "⇌", "degree": "∘", "circ": "∘", "prime": "'", "times": "×", "cdot": "·", "approx": "≈", "pm": "±",
          "Delta": "Δ", "Sigma": "Σ", "sum": "Σ", "alpha": "α", "beta": "β", "gamma": "γ", "lambda": "λ", "mu": "μ", "pi": "π",
          "leq": "≤", "le": "≤", "geq": "≥", "ge": "≥", "neq": "≠", "ne": "≠", "infty": "∞", "int": "∫", "lbrack": "[", "rbrack": "]"}
_CHARS = {"−": "-", "–": "-", "°": "∘", "º": "∘", "′": "'", "∙": "·", "⋅": "·", "∑": "Σ", "∆": "Δ", "⟶": "→", "µ": "μ"}


class LatexError(ValueError):
    """The text cannot be LaTeX: unbalanced groups or a command without its argument."""


def clean(text: str) -> str:
    """Remove the wrappers models add around the formula; the formula itself is never touched."""
    text = text.strip()
    text = re.sub(r"^```(?:latex|tex)?\s*|\s*```$", "", text).strip()
    for start, end in (("$$", "$$"), ("\\[", "\\]"), ("\\(", "\\)"), ("$", "$")):
        if text.startswith(start) and text.endswith(end) and len(text) > len(start) + len(end) and start not in text[len(start):-len(end)]:
            text = text[len(start):-len(end)].strip()
            break
    # Inline delimiters are invalid once the whole text is already inside a formula.
    return re.sub(r"(?<!\\)\\[()]", "", text).replace("\\hfill", "\\quad ").strip()


def canonical(text: str) -> str:
    """Same content gives the same string, whatever fonts, spacing, redundant braces or script order were used."""
    text = "".join(char for char in unicodedata.normalize("NFD", text) if not unicodedata.combining(char))
    parser = _Parser(_TOKEN.findall(text))
    body = parser.sequence(None)
    return "".join(body + parser.tags)


class _Parser:
    def __init__(self, tokens: list[str]) -> None:
        self.tokens, self.position, self.tags = tokens, 0, []

    def peek(self) -> str | None:
        return self.tokens[self.position] if self.position < len(self.tokens) else None

    def take(self) -> str:
        token = self.peek()
        if token is None:
            raise LatexError("comando sem argumento")
        self.position += 1
        return token

    def sequence(self, end: str | None) -> list[str]:
        found: list[str] = []
        while (token := self.peek()) != end:
            if token is None:
                raise LatexError("chave aberta sem fechamento")
            if token in ("^", "_", "'", "’") or token == "\\prime":
                found.append(self.scripts())
            else:
                found.extend(self.atom())
        if end is not None:
            self.position += 1
        return [part for part in found if part]

    def scripts(self) -> str:
        """Consecutive scripts in a fixed order, so X_a^b and X^b_a are the same."""
        above, below = "", ""
        while (token := self.peek()) in ("^", "_", "'", "’", "\\prime"):
            self.position += 1
            if token == "^":
                above += self.argument().replace("^{'}", "'")  # ^{\prime} is the same mark as '.
            elif token == "_":
                below += self.argument()
            else:
                above += "'"
        return (f"_{{{below}}}" if below else "") + (f"^{{{above}}}" if above else "")

    def argument(self) -> str:
        while self.peek() in ("\\ ", "\\,", "\\;", "\\:", "\\!"):
            self.position += 1
        if self.peek() == "}":
            raise LatexError("comando sem argumento")
        return "".join(self.atom())

    def atom(self) -> list[str]:
        token = self.take()
        if token == "{":
            return self.sequence("}")
        if token == "}":
            raise LatexError("chave fechada sem abertura")
        if token in ("&", "~", "$"):
            return []
        if not token.startswith("\\"):
            return [_CHARS.get(token, token)]
        name = token[1:].rstrip("*")
        if not name:
            raise LatexError("barra solta no fim")
        if not name[0].isalpha():
            return [name] if name in "{}%#_&|" else []  # Spacing, line breaks and accents.
        if name in _FONT:
            return self.atom() if self.peek() not in (None, "}") else []
        if name in _IGNORED or name in ("c", "v", "u", "H", "k"):  # Letter accents, like \c{c}.
            return []
        if name in ("begin", "end", "hspace", "vspace"):
            environment = self.argument()
            if name == "begin" and environment == "array" and self.peek() == "{":
                self.argument()
            return []
        if name == "tag":
            self.tags.append(f"({self.argument()})")
            return []
        name = _ALIAS.get(name, name)
        if name == "frac":
            return [f"frac{{{self.argument()}}}{{{self.argument()}}}"]
        if name == "sqrt":
            index = ""
            if self.peek() == "[":
                self.position += 1
                index = "".join(self.sequence("]"))
            return [f"sqrt[{index}]{{{self.argument()}}}"]
        return [name]


def same_formula(first: str, second: str) -> bool:
    try:
        return canonical(first) == canonical(second)
    except LatexError:
        return False
