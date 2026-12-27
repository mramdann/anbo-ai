//! The modes a program set in its terminal, read from its output.
//!
//! An agent that has run for days switched on pasting, the mouse and the
//! alternate screen when it started. That output is long gone when a new page
//! draws the terminal from its newest part, so what it set is remembered here.

use std::collections::BTreeMap;

const ESC: u8 = 0x1b;

/// Alternate screens: they say where the output after them is drawn, so they
/// go before it and never after.
const SCREENS: [u16; 3] = [47, 1047, 1049];
/// Modes that hold until they are switched off and can be said again at any
/// time. Left out on purpose: those that move the cursor or clear (3, 6,
/// 1048), and synchronized output (2026), which would hold the screen back.
const LASTING: [u16; 16] = [
    1, 7, 9, 12, 25, 1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 1016, 2004, 2031,
];
/// Longer than any mode sequence a program writes.
const MAX_SEQUENCE: usize = 64;

#[derive(Clone, Default)]
pub(super) struct Modes {
    /// Each mode a program has switched, and whether it is on.
    set: BTreeMap<u16, bool>,
    /// An escape sequence the output so far ends in, from after its ESC.
    open: Option<Vec<u8>>,
}

impl Modes {
    pub(super) fn read(&mut self, bytes: impl IntoIterator<Item = u8>) {
        for byte in bytes {
            if byte == ESC {
                self.open = Some(Vec::new());
                continue;
            }
            let Some(open) = &mut self.open else {
                continue;
            };
            open.push(byte);
            match (open.as_slice(), byte) {
                // A full reset.
                (b"c", _) => {
                    self.set.clear();
                    self.open = None;
                }
                (b"[" | b"[?", _) => {}
                ([b'[', b'?', ..], b'0'..=b'9' | b';') if open.len() < MAX_SEQUENCE => {}
                ([b'[', b'?', modes @ .., _], b'h' | b'l') => {
                    for mode in modes.split(|byte| *byte == b';') {
                        let mode = std::str::from_utf8(mode).ok().and_then(|m| m.parse().ok());
                        if let Some(mode) =
                            mode.filter(|mode| SCREENS.contains(mode) || LASTING.contains(mode))
                        {
                            self.set.insert(mode, byte == b'h');
                        }
                    }
                    self.open = None;
                }
                _ => self.open = None,
            }
        }
    }

    /// What brings a new terminal to these modes, before output is drawn.
    pub(super) fn before_output(&self) -> Vec<u8> {
        self.said(|_| true)
    }

    /// What brings a terminal that has drawn its output to these modes.
    pub(super) fn after_output(&self) -> Vec<u8> {
        self.said(|mode| !SCREENS.contains(&mode))
    }

    /// The ones switched off come first: one kind of mouse report switched off
    /// ends every kind.
    fn said(&self, which: impl Fn(u16) -> bool) -> Vec<u8> {
        [false, true]
            .into_iter()
            .flat_map(|on| self.set.iter().filter(move |(_, is_on)| **is_on == on))
            .filter(|(mode, _)| which(**mode))
            .flat_map(|(mode, on)| {
                format!("\x1b[?{mode}{}", if *on { 'h' } else { 'l' }).into_bytes()
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_what_a_program_switched_however_its_output_is_split() {
        let mut modes = Modes::default();
        for byte in
            b"\x1b[?1049h\x1b[?1000;1006h text \x1b[31m\x1b[?2004h\x1b[?25l\x1b[?2026h\x1b[?6h"
        {
            modes.read([*byte]);
        }
        assert_eq!(
            modes.before_output(),
            b"\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?1049h\x1b[?2004h"
        );
        assert_eq!(
            modes.after_output(),
            b"\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?2004h"
        );
        modes.read(*b"\x1b[?1000l\x1b[?1003h");
        assert_eq!(
            modes.after_output(),
            b"\x1b[?25l\x1b[?1000l\x1b[?1003h\x1b[?1006h\x1b[?2004h"
        );
        modes.read(*b"\x1bc");
        assert!(modes.before_output().is_empty());
    }

    #[test]
    fn a_sequence_without_an_end_is_let_go() {
        let mut modes = Modes::default();
        modes.read(*b"\x1b[?");
        modes.read(std::iter::repeat_n(b'1', 10_000));
        assert!(modes.open.is_none());
        modes.read(*b"h\x1b[?2004h");
        assert_eq!(modes.after_output(), b"\x1b[?2004h");
    }
}
