//! Pure tray state model and generated RGBA icons, kept independent of Tauri
//! so the states and priority rules are covered by unit tests.

use serde::Serialize;

use crate::hub_open::safe_hub_url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TrayState {
    NotPaired,
    Offline,
    Online,
    Working,
    Paused,
}

impl TrayState {
    pub fn key(self) -> &'static str {
        match self {
            Self::NotPaired => "not_paired",
            Self::Offline => "offline",
            Self::Online => "online",
            Self::Working => "working",
            Self::Paused => "paused",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayModel {
    pub state: TrayState,
    pub status_text: String,
    pub detail_text: Option<String>,
    pub tooltip: String,
    pub stop_enabled: bool,
    pub resume_enabled: bool,
    /// The "Open tinybots" item: on for a paired computer whose saved Hub
    /// address is a valid http(s) URL, so it can never launch anything else.
    pub open_enabled: bool,
}

pub fn build_tray_model(
    paired: bool,
    paused: bool,
    connected: bool,
    working_bots: &[String],
    hub_url: Option<&str>,
) -> TrayModel {
    let mut bots: Vec<String> = working_bots
        .iter()
        .map(|bot| bot.trim())
        .filter(|bot| !bot.is_empty())
        .map(str::to_string)
        .collect();
    bots.sort();
    bots.dedup();

    let (state, status_text) = if !paired {
        (TrayState::NotPaired, "Not paired")
    } else if paused {
        (TrayState::Paused, "Paused")
    } else if !connected {
        (TrayState::Offline, "Offline")
    } else if bots.is_empty() {
        (TrayState::Online, "Online")
    } else {
        (TrayState::Working, "Working")
    };

    let detail_text = if state == TrayState::Working {
        Some(format!("Working now: {}", bots.join(", ")))
    } else {
        None
    };
    let tooltip = match &detail_text {
        Some(detail) => format!("tinybots — {status_text} · {detail}"),
        None => format!("tinybots — {status_text}"),
    };

    TrayModel {
        state,
        status_text: status_text.to_string(),
        detail_text,
        tooltip,
        stop_enabled: paired && !paused,
        resume_enabled: paused,
        open_enabled: paired && hub_url.and_then(safe_hub_url).is_some(),
    }
}

/// Which appearance the tray icon is drawn for. macOS keeps the plush ink
/// monochrome and flips it between a light and a dark menu bar; the tiny
/// coloured state badge is identical in both. Windows/Linux ignore this and
/// always use the solid obsidian artwork.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAppearance {
    Light,
    Dark,
}

impl TrayAppearance {
    pub fn from_dark(dark: bool) -> Self {
        if dark { Self::Dark } else { Self::Light }
    }
}

const MACOS_LIGHT_NOT_PAIRED: &[u8] = include_bytes!("../icons/tray/macos-light-not-paired-44.png");
const MACOS_LIGHT_OFFLINE: &[u8] = include_bytes!("../icons/tray/macos-light-offline-44.png");
const MACOS_LIGHT_ONLINE: &[u8] = include_bytes!("../icons/tray/macos-light-online-44.png");
const MACOS_LIGHT_WORKING: &[u8] = include_bytes!("../icons/tray/macos-light-working-44.png");
const MACOS_LIGHT_WORKING_DIM: &[u8] =
    include_bytes!("../icons/tray/macos-light-working-dim-44.png");
const MACOS_LIGHT_PAUSED: &[u8] = include_bytes!("../icons/tray/macos-light-paused-44.png");

const MACOS_DARK_NOT_PAIRED: &[u8] = include_bytes!("../icons/tray/macos-dark-not-paired-44.png");
const MACOS_DARK_OFFLINE: &[u8] = include_bytes!("../icons/tray/macos-dark-offline-44.png");
const MACOS_DARK_ONLINE: &[u8] = include_bytes!("../icons/tray/macos-dark-online-44.png");
const MACOS_DARK_WORKING: &[u8] = include_bytes!("../icons/tray/macos-dark-working-44.png");
const MACOS_DARK_WORKING_DIM: &[u8] = include_bytes!("../icons/tray/macos-dark-working-dim-44.png");
const MACOS_DARK_PAUSED: &[u8] = include_bytes!("../icons/tray/macos-dark-paused-44.png");

const SOLID_NOT_PAIRED: &[u8] = include_bytes!("../icons/tray/solid-not-paired-32.png");
const SOLID_OFFLINE: &[u8] = include_bytes!("../icons/tray/solid-offline-32.png");
const SOLID_ONLINE: &[u8] = include_bytes!("../icons/tray/solid-online-32.png");
const SOLID_WORKING: &[u8] = include_bytes!("../icons/tray/solid-working-32.png");
const SOLID_WORKING_DIM: &[u8] = include_bytes!("../icons/tray/solid-working-dim-32.png");
const SOLID_PAUSED: &[u8] = include_bytes!("../icons/tray/solid-paused-32.png");

fn macos_icon_png(state: TrayState, appearance: TrayAppearance, dim: bool) -> &'static [u8] {
    if state == TrayState::Working && dim {
        return match appearance {
            TrayAppearance::Light => MACOS_LIGHT_WORKING_DIM,
            TrayAppearance::Dark => MACOS_DARK_WORKING_DIM,
        };
    }
    match appearance {
        TrayAppearance::Light => match state {
            TrayState::NotPaired => MACOS_LIGHT_NOT_PAIRED,
            TrayState::Offline => MACOS_LIGHT_OFFLINE,
            TrayState::Online => MACOS_LIGHT_ONLINE,
            TrayState::Working => MACOS_LIGHT_WORKING,
            TrayState::Paused => MACOS_LIGHT_PAUSED,
        },
        TrayAppearance::Dark => match state {
            TrayState::NotPaired => MACOS_DARK_NOT_PAIRED,
            TrayState::Offline => MACOS_DARK_OFFLINE,
            TrayState::Online => MACOS_DARK_ONLINE,
            TrayState::Working => MACOS_DARK_WORKING,
            TrayState::Paused => MACOS_DARK_PAUSED,
        },
    }
}

fn solid_icon_png(state: TrayState, dim: bool) -> &'static [u8] {
    if state == TrayState::Working && dim {
        return SOLID_WORKING_DIM;
    }
    match state {
        TrayState::NotPaired => SOLID_NOT_PAIRED,
        TrayState::Offline => SOLID_OFFLINE,
        TrayState::Online => SOLID_ONLINE,
        TrayState::Working => SOLID_WORKING,
        TrayState::Paused => SOLID_PAUSED,
    }
}

fn tray_icon_png(state: TrayState, appearance: TrayAppearance, dim: bool) -> &'static [u8] {
    let dim = dim && state == TrayState::Working;
    if cfg!(target_os = "macos") {
        macos_icon_png(state, appearance, dim)
    } else {
        solid_icon_png(state, dim)
    }
}

/// RGBA icon for one tray state and animation frame. macOS uses a 44x44
/// (22pt @2x) asset whose plush is monochrome ink chosen for the menu-bar
/// appearance and whose only colour is the tiny state badge. Windows/Linux use
/// the 32x32 solid icon. `working_dim` selects the dimmer second frame of the
/// Working blink; it is ignored for every other state. The PNGs are generated
/// by `scripts/generate-tray-icons.mjs`; decoding them here gives Tauri the raw
/// pixels its tray API expects.
pub fn tray_icon_frame(
    state: TrayState,
    appearance: TrayAppearance,
    working_dim: bool,
) -> (Vec<u8>, u32, u32) {
    let decoded = image::load_from_memory(tray_icon_png(state, appearance, working_dim))
        .expect("embedded tray icon PNG must decode");
    let image = decoded.to_rgba8();
    let (width, height) = image.dimensions();
    (image.into_raw(), width, height)
}

/// Steady icon for one tray state (the bright Working frame on Working).
pub fn tray_icon_rgba(state: TrayState) -> (Vec<u8>, u32, u32) {
    tray_icon_frame(state, TrayAppearance::Light, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    use image::RgbaImage;

    const STATES: [TrayState; 5] = [
        TrayState::NotPaired,
        TrayState::Offline,
        TrayState::Online,
        TrayState::Working,
        TrayState::Paused,
    ];

    fn bots(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| (*name).to_string()).collect()
    }

    fn decode(bytes: &[u8]) -> RgbaImage {
        image::load_from_memory(bytes)
            .expect("embedded tray icon must be a valid PNG")
            .to_rgba8()
    }

    fn alpha_bounds(image: &RgbaImage) -> (u32, u32, u32, u32) {
        let (width, height) = image.dimensions();
        let mut min_x = width;
        let mut min_y = height;
        let mut max_x = 0;
        let mut max_y = 0;
        for (x, y, pixel) in image.enumerate_pixels() {
            if pixel[3] > 8 {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
        }
        assert!(
            min_x <= max_x && min_y <= max_y,
            "icon is fully transparent"
        );
        (min_x, min_y, max_x, max_y)
    }

    #[test]
    fn tray_states_follow_priority_and_menu_enabled_rules() {
        let not_paired = build_tray_model(false, true, false, &[], None);
        assert_eq!(not_paired.state, TrayState::NotPaired);
        assert_eq!(not_paired.status_text, "Not paired");
        assert!(!not_paired.stop_enabled);
        assert!(not_paired.resume_enabled);

        let paused = build_tray_model(true, true, true, &bots(&["pip"]), None);
        assert_eq!(paused.state, TrayState::Paused);
        assert!(!paused.stop_enabled);
        assert!(paused.resume_enabled);

        let offline = build_tray_model(true, false, false, &[], None);
        assert_eq!(offline.state, TrayState::Offline);
        assert!(offline.stop_enabled);
        assert!(!offline.resume_enabled);

        let online = build_tray_model(true, false, true, &[], None);
        assert_eq!(online.state, TrayState::Online);
        assert_eq!(online.status_text, "Online");

        let working = build_tray_model(true, false, true, &bots(&["sunny", "pip", "sunny"]), None);
        assert_eq!(working.state, TrayState::Working);
        assert_eq!(
            working.detail_text.as_deref(),
            Some("Working now: pip, sunny")
        );
        assert!(working.tooltip.contains("pip, sunny"));
    }

    #[test]
    fn open_tinybots_is_enabled_only_for_a_paired_valid_hub_address() {
        let hub = Some("https://hub.example.com");
        assert!(build_tray_model(true, false, true, &[], hub).open_enabled);
        assert!(build_tray_model(true, true, false, &[], hub).open_enabled);
        // Not paired: disabled even with a saved address still on disk.
        assert!(!build_tray_model(false, false, false, &[], hub).open_enabled);
        // Paired but the saved address is missing or not a plain http(s) URL.
        assert!(!build_tray_model(true, false, true, &[], None).open_enabled);
        for bad in [
            "",
            "not a url",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://user:hunter2@hub.example.com",
        ] {
            assert!(
                !build_tray_model(true, false, true, &[], Some(bad)).open_enabled,
                "enabled for {bad:?}"
            );
        }
    }

    fn tinted_badge_pixels(image: &RgbaImage) -> Vec<(u32, u32, [u8; 4])> {
        image
            .enumerate_pixels()
            .filter(|(_, _, pixel)| {
                let [r, g, b, a] = pixel.0;
                a > 32 && r.max(g).max(b) - r.min(g).min(b) > 20
            })
            .map(|(x, y, pixel)| (x, y, pixel.0))
            .collect()
    }

    fn green_energy(image: &RgbaImage) -> u64 {
        image
            .pixels()
            .filter(|pixel| {
                let [r, g, b, a] = pixel.0;
                a > 32 && g > r.saturating_add(20) && g > b.saturating_add(20)
            })
            .map(|pixel| pixel.0[1] as u64 * pixel.0[3] as u64)
            .sum()
    }

    #[test]
    fn every_tray_icon_state_has_distinct_visible_pixels() {
        let expected_size = if cfg!(target_os = "macos") { 44 } else { 32 };
        let mut icons = Vec::new();
        for state in STATES {
            let (rgba, width, height) = tray_icon_rgba(state);
            assert_eq!((width, height), (expected_size, expected_size));
            assert_eq!(rgba.len(), (width * height * 4) as usize);
            assert!(rgba.chunks(4).any(|pixel| pixel[3] > 0));
            icons.push(rgba);
        }
        for left in 0..icons.len() {
            for right in (left + 1)..icons.len() {
                assert_ne!(icons[left], icons[right]);
            }
        }
    }

    #[test]
    fn macos_uses_coloured_appearance_assets_and_other_platforms_use_the_solid_ones() {
        let (_, width, height) = tray_icon_rgba(TrayState::Online);
        let expected = if cfg!(target_os = "macos") { 44 } else { 32 };
        assert_eq!((width, height), (expected, expected));
        let (_, light_width, _) = tray_icon_frame(TrayState::Online, TrayAppearance::Light, false);
        let (_, dark_width, _) = tray_icon_frame(TrayState::Online, TrayAppearance::Dark, false);
        assert_eq!((light_width, dark_width), (expected, expected));
    }

    #[test]
    fn all_embedded_icon_assets_decode_at_the_expected_sizes() {
        for state in STATES {
            assert_eq!(decode(solid_icon_png(state, false)).dimensions(), (32, 32));
            for appearance in [TrayAppearance::Light, TrayAppearance::Dark] {
                assert_eq!(
                    decode(macos_icon_png(state, appearance, false)).dimensions(),
                    (44, 44),
                    "{state:?} {appearance:?}"
                );
                if state == TrayState::Working {
                    assert_eq!(
                        decode(macos_icon_png(state, appearance, true)).dimensions(),
                        (44, 44),
                        "{state:?} {appearance:?} dim"
                    );
                }
            }
        }
        assert_eq!(decode(SOLID_WORKING_DIM).dimensions(), (32, 32));
    }

    #[test]
    fn macos_icons_adapt_the_monochrome_plush_and_keep_colour_in_the_tiny_badge() {
        for appearance in [TrayAppearance::Light, TrayAppearance::Dark] {
            let ink: [u8; 3] = match appearance {
                TrayAppearance::Light => [29, 34, 40],
                TrayAppearance::Dark => [244, 244, 246],
            };
            for state in STATES {
                for dim in [false, true] {
                    if dim && state != TrayState::Working {
                        continue;
                    }
                    let image = decode(macos_icon_png(state, appearance, dim));
                    assert_eq!(image.dimensions(), (44, 44));
                    let mut ink_pixels = 0;
                    for (x, y, pixel) in image.enumerate_pixels() {
                        let [r, g, b, a] = pixel.0;
                        if a <= 32 {
                            continue;
                        }
                        let spread = r.max(g).max(b) - r.min(g).min(b);
                        if [r, g, b] == ink {
                            ink_pixels += 1;
                        }
                        let in_badge = (29..=41).contains(&x) && (29..=41).contains(&y);
                        if spread > 20 {
                            // Only the small badge in the lower-right corner
                            // carries colour; the plush itself is monochrome ink.
                            assert!(in_badge, "{appearance:?} {state:?} colour at ({x}, {y})");
                        } else if !in_badge {
                            assert!(
                                spread <= 16,
                                "{appearance:?} {state:?} plush pixel at ({x}, {y}) is tinted"
                            );
                        }
                    }
                    assert!(
                        ink_pixels > 500,
                        "{appearance:?} {state:?} did not use the expected plush ink"
                    );
                    let coloured = tinted_badge_pixels(&image);
                    assert!(
                        !coloured.is_empty(),
                        "{appearance:?} {state:?} badge lost colour"
                    );
                    assert!(
                        coloured.len() < 100,
                        "{appearance:?} {state:?} colour is not limited to a tiny badge"
                    );
                }
            }
        }
    }

    #[test]
    fn macos_icons_keep_the_eighteen_point_art_box_and_readable_eyes() {
        for appearance in [TrayAppearance::Light, TrayAppearance::Dark] {
            for state in STATES {
                let image = decode(macos_icon_png(state, appearance, false));
                let (min_x, min_y, max_x, max_y) = alpha_bounds(&image);
                let width = max_x - min_x + 1;
                let height = max_y - min_y + 1;
                assert!(
                    (34..=38).contains(&width),
                    "{appearance:?} {state:?} width {width}"
                );
                assert!(
                    (34..=38).contains(&height),
                    "{appearance:?} {state:?} height {height}"
                );
                assert!(min_x >= 2 && min_y >= 2);
                assert!(max_x <= 41 && max_y <= 41);
            }
            let online = decode(macos_icon_png(TrayState::Online, appearance, false));
            // Eye whites are negative space cut out of the plush; pupils stay
            // opaque islands, so the deadpan face reads in either appearance.
            for (x, y) in [(19, 22), (31, 22)] {
                assert!(online.get_pixel(x, y)[3] < 32, "eye white at ({x}, {y})");
            }
            for (x, y) in [(16, 24), (28, 24), (16, 20), (28, 20)] {
                assert!(online.get_pixel(x, y)[3] > 200, "eye ink at ({x}, {y})");
            }
        }
    }

    #[test]
    fn working_indicator_is_green_and_blinks_to_a_dimmer_green_frame() {
        let pairs = [
            (
                decode(solid_icon_png(TrayState::Working, false)),
                decode(solid_icon_png(TrayState::Working, true)),
                "solid",
            ),
            (
                decode(macos_icon_png(
                    TrayState::Working,
                    TrayAppearance::Light,
                    false,
                )),
                decode(macos_icon_png(
                    TrayState::Working,
                    TrayAppearance::Light,
                    true,
                )),
                "macOS light",
            ),
            (
                decode(macos_icon_png(
                    TrayState::Working,
                    TrayAppearance::Dark,
                    false,
                )),
                decode(macos_icon_png(
                    TrayState::Working,
                    TrayAppearance::Dark,
                    true,
                )),
                "macOS dark",
            ),
        ];
        for (bright, dim, label) in pairs {
            assert_ne!(bright.as_raw(), dim.as_raw(), "{label} has no blink frames");
            let bright_energy = green_energy(&bright);
            let dim_energy = green_energy(&dim);
            assert!(bright_energy > 0, "{label} working badge is not green");
            assert!(dim_energy > 0, "{label} dim frame lost its green");
            assert!(
                bright_energy > dim_energy * 3 / 2,
                "{label} blink is not a visible pulse ({bright_energy} vs {dim_energy})"
            );
            for (frame, phase) in [(&bright, "bright"), (&dim, "dim")] {
                for (x, y, [r, g, b, _]) in tinted_badge_pixels(frame) {
                    assert!(
                        g > r && g > b,
                        "{label} {phase} working badge at ({x}, {y}) is not green: ({r}, {g}, {b})"
                    );
                }
            }
        }
    }

    #[test]
    fn other_state_accents_match_the_mapping_in_both_macos_appearances() {
        for appearance in [TrayAppearance::Light, TrayAppearance::Dark] {
            let online = decode(macos_icon_png(TrayState::Online, appearance, false));
            for (_, _, [r, g, b, _]) in tinted_badge_pixels(&online) {
                assert!(g > r && g > b, "online is not green");
            }
            let paused = decode(macos_icon_png(TrayState::Paused, appearance, false));
            for (_, _, [r, g, b, _]) in tinted_badge_pixels(&paused) {
                assert!(r > g && g > b, "paused is not amber");
            }
            for state in [TrayState::NotPaired, TrayState::Offline] {
                let image = decode(macos_icon_png(state, appearance, false));
                for (_, _, [r, g, b, _]) in tinted_badge_pixels(&image) {
                    let spread = r.max(g).max(b) - r.min(g).min(b);
                    assert!(spread <= 24, "{state:?} is not a restrained neutral accent");
                }
            }
        }
    }

    #[test]
    fn solid_icons_are_colored_and_keep_the_state_badge_visible() {
        for state in STATES {
            for dim in [false, true] {
                if dim && state != TrayState::Working {
                    continue;
                }
                let image = decode(solid_icon_png(state, dim));
                let mut has_colour = false;
                for pixel in image.pixels() {
                    if pixel[3] > 32 && (pixel[0] != pixel[1] || pixel[1] != pixel[2]) {
                        has_colour = true;
                        break;
                    }
                }
                assert!(has_colour, "{state:?} solid icon has no state colour");
                assert!(
                    image.pixels().any(|pixel| pixel[3] == 0),
                    "{state:?} solid icon should keep transparent corners"
                );
                assert!(
                    image.pixels().any(|pixel| pixel[3] == 255),
                    "{state:?} solid icon should have opaque artwork"
                );
            }
        }
    }
}
