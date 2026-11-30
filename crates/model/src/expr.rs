//! Expressions used by object animations: a small, safe language over tag
//! values, evaluated in the browser (`web/shared/expr.js`, same grammar) and
//! checked here.
//!
//! ```text
//! FM_01_START                          a tag (true when non-zero / true)
//! FM_01_MassFlow > 1 and not FM_01_Alarm
//! (FM_01_Density - 800) / 2            arithmetic
//! max(FM_01_MassFlow, FM_02_MassFlow) >= 100
//! FM_01_Mode == 'auto'                 strings in single or double quotes
//! ```
//!
//! Operators, loosest first: `or ||`, `and &&`, `not !`, comparisons
//! `== != < <= > >=`, `+ -`, `* / %`, unary `-`. Functions: `abs`, `min`,
//! `max`, `round`, `floor`, `ceil`, `clamp(x, lo, hi)`. Identifiers are tag
//! names; `true` and `false` are constants.

use std::collections::BTreeSet;
use std::fmt;

#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    Num(f64),
    Str(String),
    Bool(bool),
    Tag(String),
    Unary(char, Box<Expr>),
    Binary(String, Box<Expr>, Box<Expr>),
    Call(String, Vec<Expr>),
}

pub const FUNCTIONS: &[(&str, usize, usize)] = &[("abs", 1, 1), ("min", 1, 16), ("max", 1, 16), ("round", 1, 1), ("floor", 1, 1), ("ceil", 1, 1), ("clamp", 3, 3)];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError {
    pub at: usize,
    pub message: String,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} (at character {})", self.message, self.at + 1)
    }
}

impl std::error::Error for ParseError {}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Ident(String),
    Op(String),
    LParen,
    RParen,
    Comma,
}

fn lex(src: &str) -> Result<Vec<(usize, Tok)>, ParseError> {
    let chars: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let err = |at: usize, m: &str| ParseError { at, message: m.to_string() };
    while i < chars.len() {
        let c = chars[i];
        let start = i;
        if c.is_whitespace() {
            i += 1;
        } else if c.is_ascii_digit() || (c == '.' && chars.get(i + 1).is_some_and(|d| d.is_ascii_digit())) {
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                i += 1;
            }
            if i < chars.len() && (chars[i] == 'e' || chars[i] == 'E') {
                let mut j = i + 1;
                if j < chars.len() && (chars[j] == '+' || chars[j] == '-') {
                    j += 1;
                }
                if j < chars.len() && chars[j].is_ascii_digit() {
                    i = j;
                    while i < chars.len() && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                }
            }
            let text: String = chars[start..i].iter().collect();
            let n = text.parse::<f64>().map_err(|_| err(start, &format!("{text:?} is not a number")))?;
            out.push((start, Tok::Num(n)));
        } else if c.is_alphabetic() || c == '_' {
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_' || chars[i] == '.') {
                i += 1;
            }
            out.push((start, Tok::Ident(chars[start..i].iter().collect())));
        } else if c == '\'' || c == '"' {
            i += 1;
            let mut s = String::new();
            while i < chars.len() && chars[i] != c {
                s.push(chars[i]);
                i += 1;
            }
            if i >= chars.len() {
                return Err(err(start, "the text is not closed with a quote"));
            }
            i += 1;
            out.push((start, Tok::Str(s)));
        } else if c == '(' {
            i += 1;
            out.push((start, Tok::LParen));
        } else if c == ')' {
            i += 1;
            out.push((start, Tok::RParen));
        } else if c == ',' {
            i += 1;
            out.push((start, Tok::Comma));
        } else {
            let two: String = chars[i..(i + 2).min(chars.len())].iter().collect();
            let op = if ["==", "!=", "<=", ">=", "&&", "||"].contains(&two.as_str()) {
                two
            } else if "+-*/%<>!=".contains(c) {
                c.to_string()
            } else {
                return Err(err(start, &format!("unexpected {c:?}")));
            };
            if op == "=" {
                return Err(err(start, "use == to compare"));
            }
            i += op.chars().count();
            out.push((start, Tok::Op(op)));
        }
    }
    Ok(out)
}

struct Parser {
    toks: Vec<(usize, Tok)>,
    pos: usize,
    len: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos).map(|t| &t.1)
    }
    fn at(&self) -> usize {
        self.toks.get(self.pos).map(|t| t.0).unwrap_or(self.len)
    }
    fn err<T>(&self, m: impl Into<String>) -> Result<T, ParseError> {
        Err(ParseError { at: self.at(), message: m.into() })
    }
    /// Consumes an operator (symbol or keyword) from `ops`.
    fn op(&mut self, ops: &[&str]) -> Option<String> {
        let t = match self.peek()? {
            Tok::Op(o) => o.clone(),
            Tok::Ident(w) => w.to_ascii_lowercase(),
            _ => return None,
        };
        if ops.contains(&t.as_str()) {
            self.pos += 1;
            Some(t)
        } else {
            None
        }
    }
    fn or(&mut self) -> Result<Expr, ParseError> {
        let mut l = self.and()?;
        while self.op(&["or", "||"]).is_some() {
            l = Expr::Binary("or".into(), Box::new(l), Box::new(self.and()?));
        }
        Ok(l)
    }
    fn and(&mut self) -> Result<Expr, ParseError> {
        let mut l = self.not()?;
        while self.op(&["and", "&&"]).is_some() {
            l = Expr::Binary("and".into(), Box::new(l), Box::new(self.not()?));
        }
        Ok(l)
    }
    fn not(&mut self) -> Result<Expr, ParseError> {
        if self.op(&["not", "!"]).is_some() {
            return Ok(Expr::Unary('!', Box::new(self.not()?)));
        }
        self.cmp()
    }
    fn cmp(&mut self) -> Result<Expr, ParseError> {
        let l = self.add()?;
        if let Some(op) = self.op(&["==", "!=", "<", "<=", ">", ">="]) {
            return Ok(Expr::Binary(op, Box::new(l), Box::new(self.add()?)));
        }
        Ok(l)
    }
    fn add(&mut self) -> Result<Expr, ParseError> {
        let mut l = self.mul()?;
        while let Some(op) = self.op(&["+", "-"]) {
            l = Expr::Binary(op, Box::new(l), Box::new(self.mul()?));
        }
        Ok(l)
    }
    fn mul(&mut self) -> Result<Expr, ParseError> {
        let mut l = self.unary()?;
        while let Some(op) = self.op(&["*", "/", "%"]) {
            l = Expr::Binary(op, Box::new(l), Box::new(self.unary()?));
        }
        Ok(l)
    }
    fn unary(&mut self) -> Result<Expr, ParseError> {
        if self.op(&["-"]).is_some() {
            return Ok(Expr::Unary('-', Box::new(self.unary()?)));
        }
        if self.op(&["+"]).is_some() {
            return self.unary();
        }
        self.atom()
    }
    fn atom(&mut self) -> Result<Expr, ParseError> {
        let Some(t) = self.peek().cloned() else { return self.err("the expression ends too early") };
        self.pos += 1;
        match t {
            Tok::Num(n) => Ok(Expr::Num(n)),
            Tok::Str(s) => Ok(Expr::Str(s)),
            Tok::LParen => {
                let e = self.or()?;
                if self.peek() != Some(&Tok::RParen) {
                    return self.err("missing )");
                }
                self.pos += 1;
                Ok(e)
            }
            Tok::Ident(name) => {
                let lower = name.to_ascii_lowercase();
                if lower == "true" || lower == "false" {
                    return Ok(Expr::Bool(lower == "true"));
                }
                if ["and", "or", "not"].contains(&lower.as_str()) {
                    self.pos -= 1;
                    return self.err(format!("{name:?} needs something before it"));
                }
                if self.peek() == Some(&Tok::LParen) {
                    self.pos += 1;
                    let Some(&(_, min, max)) = FUNCTIONS.iter().find(|f| f.0 == lower) else {
                        self.pos -= 2;
                        return self.err(format!("unknown function {name:?}"));
                    };
                    let mut args = Vec::new();
                    if self.peek() != Some(&Tok::RParen) {
                        loop {
                            args.push(self.or()?);
                            if self.peek() == Some(&Tok::Comma) {
                                self.pos += 1;
                            } else {
                                break;
                            }
                        }
                    }
                    if self.peek() != Some(&Tok::RParen) {
                        return self.err("missing ) after the function's arguments");
                    }
                    self.pos += 1;
                    if args.len() < min || args.len() > max {
                        return self.err(format!("{lower} takes {}", if min == max { min.to_string() } else { format!("{min} to {max}") } + " argument(s)"));
                    }
                    return Ok(Expr::Call(lower, args));
                }
                Ok(Expr::Tag(name))
            }
            Tok::Op(o) => {
                self.pos -= 1;
                self.err(format!("unexpected {o:?}"))
            }
            Tok::RParen => {
                self.pos -= 1;
                self.err("unexpected )")
            }
            Tok::Comma => {
                self.pos -= 1;
                self.err("unexpected ,")
            }
        }
    }
}

pub fn parse(src: &str) -> Result<Expr, ParseError> {
    let toks = lex(src)?;
    if toks.is_empty() {
        return Err(ParseError { at: 0, message: "the expression is empty".into() });
    }
    let mut p = Parser { toks, pos: 0, len: src.chars().count() };
    let e = p.or()?;
    if p.pos < p.toks.len() {
        return p.err("unexpected text after the expression");
    }
    Ok(e)
}

/// Tag names an expression reads.
pub fn tags(e: &Expr) -> BTreeSet<String> {
    fn walk(e: &Expr, out: &mut BTreeSet<String>) {
        match e {
            Expr::Tag(t) => {
                out.insert(t.clone());
            }
            Expr::Unary(_, x) => walk(x, out),
            Expr::Binary(_, a, b) => {
                walk(a, out);
                walk(b, out);
            }
            Expr::Call(_, args) => args.iter().for_each(|a| walk(a, out)),
            _ => {}
        }
    }
    let mut out = BTreeSet::new();
    walk(e, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_lists_tags() {
        let e = parse("FM_01_MassFlow > 1 and not FM_01_Alarm || max(A, B * 2) >= -3.5e1").unwrap();
        assert_eq!(tags(&e).into_iter().collect::<Vec<_>>(), ["A", "B", "FM_01_Alarm", "FM_01_MassFlow"]);
        assert_eq!(parse("Mode == 'auto'").unwrap(), Expr::Binary("==".into(), Box::new(Expr::Tag("Mode".into())), Box::new(Expr::Str("auto".into()))));
        assert_eq!(parse("-(1 + 2) * 3").unwrap(), Expr::Binary("*".into(), Box::new(Expr::Unary('-', Box::new(Expr::Binary("+".into(), Box::new(Expr::Num(1.0)), Box::new(Expr::Num(2.0)))))), Box::new(Expr::Num(3.0))));
        assert_eq!(parse("TRUE").unwrap(), Expr::Bool(true));
    }

    #[test]
    fn reports_mistakes() {
        for (src, needle) in [
            ("", "empty"),
            ("A >", "ends too early"),
            ("A = 1", "use =="),
            ("(A + 1", "missing )"),
            ("foo(1)", "unknown function"),
            ("clamp(1, 2)", "takes 3"),
            ("A B", "after the expression"),
            ("'open", "not closed"),
            ("A # 2", "unexpected"),
            ("and A", "needs something"),
        ] {
            let e = parse(src).unwrap_err();
            assert!(e.message.contains(needle), "{src:?}: {e}");
        }
    }
}
