mod anvil;
mod model;
mod scan;
mod surface;
mod vmap;

use anyhow::Result;
use clap::{Parser, Subcommand, ValueEnum};
use serde_json::json;
use std::{path::PathBuf, process::ExitCode};

#[derive(Parser)]
#[command(version, about = "Offline Minecraft Anvil to VMAP v1 scanner")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}
#[derive(Subcommand)]
enum Command {
    /// Extract from an offline save. The plugin must NOT write to the output directory.
    Scan(Scan),
    /// Validate the global palette and every active frame in every shard.
    Verify {
        #[arg(long)]
        dir: PathBuf,
        #[arg(long)]
        json: bool,
    },
}
#[derive(Clone, Copy, ValueEnum)]
#[repr(u8)]
enum Dimension {
    Overworld,
    Nether,
    End,
}
#[derive(clap::Args)]
struct Scan {
    #[arg(long)]
    world_dir: PathBuf,
    #[arg(long)]
    out_dir: PathBuf,
    #[arg(long, value_enum)]
    dimension: Dimension,
    /// Worker count (default: available CPUs, capped at 32).
    #[arg(long,value_parser=clap::value_parser!(u16).range(1..=256))]
    threads: Option<u16>,
    /// Working-set target in MiB (not a hard process RSS limit).
    #[arg(long, value_name="MB", default_value_t=300, value_parser=clap::value_parser!(u32).range(128..=65536))]
    mem_budget_mb: u32,
    #[arg(long,default_value_t=3,value_parser=clap::value_parser!(i32).range(1..=19))]
    zstd_level: i32,
    #[arg(long)]
    incremental: bool,
    /// Inclusive minimum Anvil region coordinates, not block coordinates.
    #[arg(long,value_name="RX,RZ",allow_hyphen_values=true,value_parser=parse_coord)]
    min_region: Option<model::Coord>,
    /// Inclusive maximum Anvil region coordinates.
    #[arg(long,value_name="RX,RZ",allow_hyphen_values=true,value_parser=parse_coord)]
    max_region: Option<model::Coord>,
    #[arg(long)]
    json: bool,
}
fn parse_coord(s: &str) -> Result<model::Coord> {
    let (x, z) = s
        .split_once(',')
        .ok_or_else(|| anyhow::anyhow!("expected rx,rz"))?;
    Ok((x.parse()?, z.parse()?))
}
fn main() -> ExitCode {
    let cmd = Cli::parse().command;
    let machine = match &cmd {
        Command::Scan(s) => s.json,
        Command::Verify { json, .. } => *json,
    };
    let result = (|| -> Result<(serde_json::Value, String)> {
        match cmd {
            Command::Scan(s) => {
                let r = scan::run(s)?;
                let msg = format!(
                    "Scanned {} regions, skipped {}, removed {}; wrote {} superchunks in {} shards.",
                    r.regions_scanned,
                    r.regions_skipped,
                    r.regions_removed,
                    r.superchunks_written,
                    r.shards_written
                );
                Ok((serde_json::to_value(r)?, msg))
            }
            Command::Verify { dir, .. } => {
                let (shards, superchunks) = vmap::verify(&dir)?;
                Ok((
                    json!({"shards":shards,"superchunks":superchunks}),
                    format!("Verified {shards} shards, {superchunks} superchunks (LOD0–4)."),
                ))
            }
        }
    })();
    match result {
        Ok((v, msg)) => {
            if machine {
                println!("{v}")
            } else {
                println!("{msg}")
            };
            ExitCode::SUCCESS
        }
        Err(e) => {
            if machine {
                println!("{}", json!({"error":format!("{e:#}")}))
            } else {
                eprintln!("Error: {e:#}")
            };
            ExitCode::FAILURE
        }
    }
}
