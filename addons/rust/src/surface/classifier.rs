//! Port of `core/.../model/BlockClassifier.kt` (air / opaque-full split) and the parts of
//! `BlockStateId` / `VanillaPropertyDefaults` it depends on. The vanilla tables are read verbatim from
//! the `:core` resources (single source of truth) via `include_str!`.

use std::collections::HashMap;
use std::sync::LazyLock;

const OPAQUE_FULL_BLOCKS: &str = include_str!(
    "../../../../core/src/main/resources/org/tsl/yuiatlas/core/model/opaque_full_blocks.txt"
);
const DEFAULT_PROPERTIES: &str = include_str!(
    "../../../../core/src/main/resources/org/tsl/yuiatlas/core/model/default_properties.tsv"
);

const AIR_IDS: [&str; 4] = [
    "minecraft:air",
    "minecraft:cave_air",
    "minecraft:void_air",
    "minecraft:bubble_column",
];

/// Blocks whose fluid state is always water (`BlockClassifier.ALWAYS_WATERLOGGED`).
const ALWAYS_WATERLOGGED: [&str; 4] = [
    "minecraft:seagrass",
    "minecraft:tall_seagrass",
    "minecraft:kelp",
    "minecraft:kelp_plant",
];

type Props = Vec<(String, String)>;

struct Tables {
    /// block id -> required property subsets; empty list = every state is opaque.
    opaque: HashMap<String, Vec<Props>>,
    /// block id -> registry default properties.
    defaults: HashMap<String, HashMap<String, String>>,
}

static TABLES: LazyLock<Tables> = LazyLock::new(|| Tables {
    opaque: load_opaque(),
    defaults: load_defaults(),
});

/// `BlockStateId.normalizeId`: lower-case, add `minecraft:` when missing, blank -> `minecraft:air`.
pub fn normalize_id(raw: &str) -> String {
    let s = raw.trim().to_lowercase();
    if s.is_empty() || s == ":" {
        return "minecraft:air".to_string();
    }
    if s.contains(':') {
        s
    } else {
        format!("minecraft:{s}")
    }
}

/// `BlockStateId.blockIdOf`: normalized id without properties.
pub fn block_id_of(state: &str) -> String {
    match state.find('[') {
        Some(b) => normalize_id(&state[..b]),
        None => normalize_id(state),
    }
}

/// `BlockStateId.parse`: lenient `(id, properties)`; later duplicate keys overwrite earlier ones.
fn parse(state: &str) -> (String, Props) {
    let s = state.trim();
    let Some(bracket) = s.find('[') else {
        return (normalize_id(s), Vec::new());
    };
    let id = normalize_id(&s[..bracket]);
    let end = match s.rfind(']') {
        Some(e) if e >= bracket => e,
        _ => s.len(),
    };
    let mut props: Props = Vec::new();
    for kv in s[bracket + 1..end].split(',') {
        let Some(eq) = kv.find('=') else { continue };
        if eq == 0 {
            continue;
        }
        let k = kv[..eq].trim().to_lowercase();
        let v = kv[eq + 1..].trim().to_lowercase();
        if k.is_empty() || v.is_empty() {
            continue;
        }
        match props.iter_mut().find(|(pk, _)| *pk == k) {
            Some(slot) => slot.1 = v,
            None => props.push((k, v)),
        }
    }
    (id, props)
}

/// `air`, `cave_air`, `void_air`, `bubble_column` (project rule: bubble columns are air).
pub fn is_air(state: &str) -> bool {
    let id = block_id_of(state);
    AIR_IDS.contains(&id.as_str())
}

/// Vanilla opaque full cube per `opaque_full_blocks.txt`; missing properties use registry defaults.
pub fn is_opaque_full(state: &str) -> bool {
    let t = &*TABLES;
    let (name, props) = parse(state);
    let Some(conditions) = t.opaque.get(&name) else {
        return false;
    };
    if conditions.is_empty() {
        return true;
    }
    let defaults = t.defaults.get(&name);
    conditions.iter().any(|cond| {
        cond.iter().all(|(k, v)| {
            let actual = props
                .iter()
                .find(|(pk, _)| pk == k)
                .map(|(_, pv)| pv.as_str())
                .or_else(|| defaults.and_then(|d| d.get(k)).map(String::as_str));
            actual == Some(v.as_str())
        })
    })
}

/// `BlockClassifier.hasWater`: water itself, always-waterlogged plants, or `waterlogged=true`
/// (missing property falls back to the vanilla registry default).
pub fn has_water(state: &str) -> bool {
    let (name, props) = parse(state);
    if name == "minecraft:water" || ALWAYS_WATERLOGGED.contains(&name.as_str()) {
        return true;
    }
    let actual = props
        .iter()
        .find(|(k, _)| k == "waterlogged")
        .map(|(_, v)| v.as_str())
        .or_else(|| {
            TABLES
                .defaults
                .get(&name)
                .and_then(|d| d.get("waterlogged"))
                .map(String::as_str)
        });
    actual == Some("true")
}

fn lines(src: &str) -> impl Iterator<Item = &str> {
    src.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
}

fn load_opaque() -> HashMap<String, Vec<Props>> {
    let mut out: HashMap<String, Vec<Props>> = HashMap::new();
    let mut all: std::collections::HashSet<String> = Default::default();
    for line in lines(OPAQUE_FULL_BLOCKS) {
        let (name, props) = parse(line);
        if props.is_empty() {
            all.insert(name.clone());
            out.insert(name, Vec::new());
        } else if !all.contains(&name) {
            out.entry(name).or_default().push(props);
        }
    }
    out
}

fn load_defaults() -> HashMap<String, HashMap<String, String>> {
    let mut out = HashMap::new();
    for line in DEFAULT_PROPERTIES.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split('\t');
        let (Some(properties), Some(ids)) = (parts.next(), parts.next()) else {
            continue;
        };
        let values: HashMap<String, String> = properties
            .split(',')
            .map(|p| match p.find('=') {
                Some(eq) => (p[..eq].to_string(), p[eq + 1..].to_string()),
                None => (p.to_string(), p.to_string()),
            })
            .collect();
        for id in ids.split(' ') {
            out.insert(format!("minecraft:{id}"), values.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tables_load_from_core_resources() {
        assert!(TABLES.opaque.len() > 300, "opaque table parsed");
        assert!(TABLES.defaults.len() > 300, "defaults table parsed");
        assert_eq!(
            Some("false"),
            TABLES.defaults["minecraft:piston"]
                .get("extended")
                .map(String::as_str)
        );
    }

    #[test]
    fn ids_are_normalized_like_block_state_id() {
        assert_eq!("minecraft:air", block_id_of(""));
        assert_eq!(
            "minecraft:grass_block",
            block_id_of("minecraft:grass_block[snowy=false]")
        );
        assert_eq!("minecraft:stone", block_id_of(" Stone "));
        let (n, p) = parse("oak_stairs[ half=TOP , facing=east,bad,=x,k=]");
        assert_eq!("minecraft:oak_stairs", n);
        assert_eq!(
            vec![
                ("half".to_string(), "top".to_string()),
                ("facing".to_string(), "east".to_string())
            ],
            p
        );
    }

    #[test]
    fn air_includes_cave_and_void_air_and_bubble_columns() {
        for s in [
            "minecraft:air",
            "air",
            "minecraft:cave_air",
            "minecraft:void_air",
            "minecraft:bubble_column[drag=true]",
        ] {
            assert!(is_air(s), "{s}");
        }
        for s in [
            "minecraft:water[level=0]",
            "minecraft:stone",
            "minecraft:barrier",
            "minecraft:light[level=15,waterlogged=false]",
        ] {
            assert!(!is_air(s), "{s}");
        }
    }

    #[test]
    fn opaque_full_cubes_follow_the_vanilla_table() {
        for s in [
            "minecraft:stone",
            "minecraft:packed_ice",
            "minecraft:blue_ice",
            "minecraft:grass_block[snowy=false]",
            "minecraft:grass_block[snowy=true]",
            "minecraft:dirt",
            "minecraft:oak_log[axis=x]",
            "minecraft:oak_planks",
            "minecraft:smooth_stone_slab[type=double]",
            "minecraft:oak_slab[type=double,waterlogged=false]",
            "minecraft:snow[layers=8]",
            "minecraft:furnace[facing=east,lit=true]",
            "minecraft:brown_mushroom_block[down=true,east=false,north=true,south=true,up=true,west=true]",
            "minecraft:piston[extended=false,facing=up]",
            "minecraft:deepslate[axis=y]",
            "minecraft:netherrack",
        ] {
            assert!(is_opaque_full(s), "{s}");
        }
        for s in [
            "minecraft:air",
            "minecraft:water[level=0]",
            "minecraft:lava[level=0]",
            "minecraft:ice",
            "minecraft:glass",
            "minecraft:oak_leaves[distance=1,persistent=false,waterlogged=false]",
            "minecraft:spruce_leaves[distance=7,persistent=true,waterlogged=false]",
            "minecraft:oak_slab[type=bottom,waterlogged=false]",
            "minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]",
            "minecraft:snow[layers=1]",
            "minecraft:piston[extended=true,facing=up]",
            "minecraft:short_grass",
            "minecraft:chest[facing=north,type=single,waterlogged=false]",
            "minecraft:dirt_path",
            "minecraft:farmland[moisture=7]",
            "minecraft:barrier",
            "minecraft:bubble_column[drag=true]",
            "mymod:custom_block",
            "minecraft:slime_block",
            "minecraft:honey_block",
            "minecraft:test_instance_block",
        ] {
            assert!(!is_opaque_full(s), "{s}");
        }
    }

    #[test]
    fn missing_properties_fall_back_to_vanilla_defaults() {
        assert!(
            !is_opaque_full("minecraft:oak_slab"),
            "default slab type is bottom"
        );
        assert!(!is_opaque_full("minecraft:snow"), "default layers is 1");
        assert!(
            is_opaque_full("minecraft:piston"),
            "default piston is retracted"
        );
        assert!(is_opaque_full("brown_mushroom_block"));
    }

    #[test]
    fn has_water_matches_kotlin_rules() {
        assert!(has_water("minecraft:water[level=0]"));
        assert!(has_water("water"));
        for s in [
            "seagrass",
            "minecraft:tall_seagrass[half=upper]",
            "kelp[age=3]",
            "kelp_plant",
        ] {
            assert!(has_water(s), "{s}");
        }
        assert!(has_water(
            "minecraft:oak_slab[type=bottom,waterlogged=true]"
        ));
        assert!(has_water("minecraft:OAK_SLAB[Waterlogged=TRUE]"));
        assert!(!has_water(
            "minecraft:oak_slab[type=bottom,waterlogged=false]"
        ));
    }

    #[test]
    fn has_water_missing_property_uses_registry_default() {
        assert!(has_water("minecraft:sea_pickle"));
        assert!(!has_water("minecraft:sea_pickle[waterlogged=false]"));
        for s in [
            "minecraft:oak_slab",
            "minecraft:chest[facing=north]",
            "minecraft:stone",
            "minecraft:lava",
            "minecraft:air",
        ] {
            assert!(!has_water(s), "{s}");
        }
    }
}
