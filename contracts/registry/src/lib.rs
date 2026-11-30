//! Proof of Trading registry: one verifiable record per shipment.
//!
//! For each shipment the contract keeps the sha256 hash of its canonical record, its outcome and
//! the exporter score. Documents never go on-chain, only the 32-byte hash.
//!
//! Roles:
//! - `admin` (the 2-of-3 multisig account on mainnet) rotates the recorder, hands over admin and
//!   upgrades the contract code.
//! - `recorder` (a low-balance account held by the TruMarket backend) writes records, outcomes and
//!   scores. It can't change a hash once written or move an outcome off its final value.
//!
//! Rules:
//! - `record_hash` is write-once.
//! - `outcome` starts as `Pending` and moves once to `Repaid`, `InsuredLoss` or `Refunded`.
//! - `score` is 0 to 100 and can be updated while the record exists.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, ContractExecutable, Env,
    String,
};

/// Longest shipment ID accepted, in bytes.
pub const MAX_ID_LEN: u32 = 64;
/// Highest exporter score.
pub const MAX_SCORE: u32 = 100;

// Ledgers close about every 5 seconds: 17_280 ledgers is ~1 day.
const DAY: u32 = 17_280;
/// On every write, entries are extended to ~120 days, covering a 90 to 120 day deal term.
/// The TTL keeper tops them up for longer terms.
pub const RECORD_TTL: u32 = 120 * DAY;
/// Only extend when under ~30 days remain, so routine writes don't pay rent every time.
const RECORD_TTL_THRESHOLD: u32 = 30 * DAY;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// A record already exists for this shipment ID; the hash is write-once.
    AlreadyRecorded = 1,
    /// No record for this shipment ID.
    NotFound = 2,
    /// The outcome is already final.
    OutcomeFinal = 3,
    /// `Pending` can't be set as an outcome; it is only the starting value.
    BadOutcome = 4,
    /// Score above 100.
    BadScore = 5,
    /// Shipment ID empty or longer than 64 bytes.
    BadId = 6,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    /// The deal is open.
    Pending,
    /// The buyer paid.
    Repaid,
    /// The credit insurer paid.
    InsuredLoss,
    /// The deal was unwound and funds returned.
    Refunded,
}

/// What the contract keeps per shipment.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShipmentRecord {
    /// sha256 of the canonical record (RFC 8785 JSON, salted). See docs/record-schema.md.
    pub record_hash: BytesN<32>,
    pub outcome: Outcome,
    /// Exporter score, 0 to 100. `None` until the first `set_score`.
    pub score: Option<u32>,
    pub recorded_at: u64,
    pub updated_at: u64,
}

#[contracttype]
enum DataKey {
    Admin,
    Recorder,
    Record(String),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Recorded {
    #[topic]
    pub id: String,
    pub record_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OutcomeSet {
    #[topic]
    pub id: String,
    pub outcome: Outcome,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScoreSet {
    #[topic]
    pub id: String,
    pub score: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecorderSet {
    pub recorder: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminSet {
    pub admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Upgraded {
    pub wasm_hash: BytesN<32>,
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(RECORD_TTL_THRESHOLD, RECORD_TTL);
}

fn require_admin(env: &Env) {
    let a: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
    a.require_auth();
    bump_instance(env);
}

fn require_recorder(env: &Env) {
    let r: Address = env.storage().instance().get(&DataKey::Recorder).unwrap();
    r.require_auth();
    bump_instance(env);
}

fn check_id(id: &String) -> Result<(), Error> {
    if id.is_empty() || id.len() > MAX_ID_LEN {
        return Err(Error::BadId);
    }
    Ok(())
}

fn load(env: &Env, id: &String) -> Result<ShipmentRecord, Error> {
    env.storage().persistent().get(&DataKey::Record(id.clone())).ok_or(Error::NotFound)
}

fn save(env: &Env, id: &String, rec: &ShipmentRecord) {
    let key = DataKey::Record(id.clone());
    env.storage().persistent().set(&key, rec);
    env.storage().persistent().extend_ttl(&key, RECORD_TTL_THRESHOLD, RECORD_TTL);
}

#[contract]
pub struct RegistryContract;

#[contractimpl]
impl RegistryContract {
    pub fn __constructor(env: Env, admin: Address, recorder: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Recorder, &recorder);
        bump_instance(&env);
    }

    // ----- recorder -----

    /// Recorder-only, once per shipment: store the record hash with outcome `Pending`.
    pub fn record(env: Env, id: String, record_hash: BytesN<32>) -> Result<(), Error> {
        require_recorder(&env);
        check_id(&id)?;
        if env.storage().persistent().has(&DataKey::Record(id.clone())) {
            return Err(Error::AlreadyRecorded);
        }
        let now = env.ledger().timestamp();
        let rec = ShipmentRecord { record_hash: record_hash.clone(), outcome: Outcome::Pending, score: None, recorded_at: now, updated_at: now };
        save(&env, &id, &rec);
        Recorded { id, record_hash }.publish(&env);
        Ok(())
    }

    /// Recorder-only: move the outcome from `Pending` to its final value, once.
    pub fn set_outcome(env: Env, id: String, outcome: Outcome) -> Result<(), Error> {
        require_recorder(&env);
        if outcome == Outcome::Pending {
            return Err(Error::BadOutcome);
        }
        let mut rec = load(&env, &id)?;
        if rec.outcome != Outcome::Pending {
            return Err(Error::OutcomeFinal);
        }
        rec.outcome = outcome;
        rec.updated_at = env.ledger().timestamp();
        save(&env, &id, &rec);
        OutcomeSet { id, outcome }.publish(&env);
        Ok(())
    }

    /// Recorder-only: set the exporter score (0 to 100) on a recorded shipment.
    pub fn set_score(env: Env, id: String, score: u32) -> Result<(), Error> {
        require_recorder(&env);
        if score > MAX_SCORE {
            return Err(Error::BadScore);
        }
        let mut rec = load(&env, &id)?;
        rec.score = Some(score);
        rec.updated_at = env.ledger().timestamp();
        save(&env, &id, &rec);
        ScoreSet { id, score }.publish(&env);
        Ok(())
    }

    // ----- admin -----

    /// Admin-only: replace the recorder. Use this to rotate a lost or compromised backend key.
    pub fn set_recorder(env: Env, recorder: Address) {
        require_admin(&env);
        env.storage().instance().set(&DataKey::Recorder, &recorder);
        RecorderSet { recorder }.publish(&env);
    }

    /// Admin-only: hand admin to another account. Both must sign, so a typo can't lock the contract.
    pub fn set_admin(env: Env, new_admin: Address) {
        require_admin(&env);
        new_admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        AdminSet { admin: new_admin }.publish(&env);
    }

    /// Admin-only: replace the contract code. Storage and the contract ID stay the same.
    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        require_admin(&env);
        env.deployer().update_current_contract(ContractExecutable::Wasm(wasm_hash.clone()));
        Upgraded { wasm_hash }.publish(&env);
    }

    // ----- read -----

    pub fn get_record(env: Env, id: String) -> Option<ShipmentRecord> {
        env.storage().persistent().get(&DataKey::Record(id))
    }

    /// True when a record exists for `id` and its hash equals `record_hash`.
    pub fn verify(env: Env, id: String, record_hash: BytesN<32>) -> bool {
        match env.storage().persistent().get::<_, ShipmentRecord>(&DataKey::Record(id)) {
            Some(rec) => rec.record_hash == record_hash,
            None => false,
        }
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    pub fn recorder(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Recorder).unwrap()
    }

    pub fn version() -> u32 {
        1
    }
}

#[cfg(test)]
mod test;
