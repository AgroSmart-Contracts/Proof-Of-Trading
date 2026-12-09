extern crate std;
use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke, storage::Persistent as _},
    Env, IntoVal, Val, Vec as SVec,
};

const NOW: u64 = 1_000;

struct T<'a> {
    env: Env,
    admin: Address,
    recorder: Address,
    stranger: Address,
    c: RegistryContractClient<'a>,
}

fn setup() -> T<'static> {
    let env = Env::default();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let recorder = Address::generate(&env);
    let stranger = Address::generate(&env);
    let id = env.register(RegistryContract, (&admin, &recorder));
    let c = RegistryContractClient::new(&env, &id);
    T { env, admin, recorder, stranger, c }
}

impl<'a> T<'a> {
    fn s(&self, v: &str) -> String {
        String::from_str(&self.env, v)
    }
    fn h(&self, b: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[b; 32])
    }
    /// Authorize exactly one call, as `who`.
    fn as_(&self, who: &Address, f: &'static str, args: SVec<Val>) -> &Self {
        self.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke { contract: &self.c.address, fn_name: f, args, sub_invokes: &[] },
        }]);
        self
    }
    fn record(&self, id: &str, b: u8) {
        let (i, h) = (self.s(id), self.h(b));
        self.as_(&self.recorder, "record", (i.clone(), h.clone()).into_val(&self.env));
        self.c.record(&i, &h);
        self.env.mock_all_auths();
    }
    fn anchor(&self, id: &str, b: u8, kind: DocKind) -> u32 {
        self.c.anchor_documents(&self.s(id), &self.entries(&[(kind, b)]))
    }
    fn entries(&self, list: &[(DocKind, u8)]) -> SVec<DocEntry> {
        let mut v = SVec::new(&self.env);
        for (kind, b) in list {
            v.push_back(DocEntry { kind: *kind, doc_hash: self.h(*b) });
        }
        v
    }
    fn emitted<E: soroban_sdk::Event>(&self, ev: &E) -> bool {
        self.env.events().all().filter_by_contract(&self.c.address).events().contains(&ev.to_xdr(&self.env, &self.c.address))
    }
}

// ----- roles -----

#[test]
fn constructor_sets_roles() {
    let t = setup();
    assert_eq!(t.c.admin(), t.admin);
    assert_eq!(t.c.recorder(), t.recorder);
    assert_eq!(t.c.version(), 2);
}

#[test]
fn only_recorder_can_record() {
    let t = setup();
    let (i, h) = (t.s("SHP-0280"), t.h(1));
    for who in [&t.stranger, &t.admin] {
        t.as_(who, "record", (i.clone(), h.clone()).into_val(&t.env));
        assert!(t.c.try_record(&i, &h).is_err(), "non-recorder must not write");
    }
    assert_eq!(t.c.get_record(&i), None);
    t.record("SHP-0280", 1);
    assert!(t.c.get_record(&i).is_some());
}

#[test]
fn only_recorder_can_set_outcome_and_score() {
    let t = setup();
    t.record("SHP-1", 1);
    let i = t.s("SHP-1");
    t.as_(&t.stranger, "set_outcome", (i.clone(), Outcome::Repaid).into_val(&t.env));
    assert!(t.c.try_set_outcome(&i, &Outcome::Repaid).is_err());
    t.as_(&t.admin, "set_score", (i.clone(), 50u32).into_val(&t.env));
    assert!(t.c.try_set_score(&i, &50).is_err());
    let rec = t.c.get_record(&i).unwrap();
    assert_eq!(rec.outcome, Outcome::Pending);
    assert_eq!(rec.score, None);
}

#[test]
fn admin_rotates_recorder_and_old_key_stops_working() {
    let t = setup();
    let new_rec = Address::generate(&t.env);
    t.as_(&t.stranger, "set_recorder", (new_rec.clone(),).into_val(&t.env));
    assert!(t.c.try_set_recorder(&new_rec).is_err(), "stranger can't rotate");
    t.as_(&t.recorder, "set_recorder", (new_rec.clone(),).into_val(&t.env));
    assert!(t.c.try_set_recorder(&new_rec).is_err(), "recorder can't rotate itself");

    t.as_(&t.admin, "set_recorder", (new_rec.clone(),).into_val(&t.env));
    t.c.set_recorder(&new_rec);
    assert!(t.emitted(&RecorderSet { recorder: new_rec.clone() }));
    assert_eq!(t.c.recorder(), new_rec);

    let (i, h) = (t.s("SHP-2"), t.h(2));
    t.as_(&t.recorder, "record", (i.clone(), h.clone()).into_val(&t.env));
    assert!(t.c.try_record(&i, &h).is_err(), "old recorder is revoked");
    t.as_(&new_rec, "record", (i.clone(), h.clone()).into_val(&t.env));
    t.c.record(&i, &h);
}

#[test]
fn set_admin_needs_both_old_and_new_admin() {
    let t = setup();
    let next = Address::generate(&t.env);
    t.as_(&t.admin, "set_admin", (next.clone(),).into_val(&t.env));
    assert!(t.c.try_set_admin(&next).is_err(), "new admin must also sign");
    t.env.mock_all_auths();
    t.c.set_admin(&next);
    let auths: std::vec::Vec<Address> = t.env.auths().into_iter().map(|(a, _)| a).collect();
    assert!(auths.contains(&t.admin) && auths.contains(&next));
    assert!(t.emitted(&AdminSet { admin: next.clone() }));
    assert_eq!(t.c.admin(), next);
}

#[test]
fn only_admin_can_upgrade() {
    let t = setup();
    let wasm = t.h(9);
    for who in [&t.stranger, &t.recorder] {
        t.as_(who, "upgrade", (wasm.clone(),).into_val(&t.env));
        assert!(t.c.try_upgrade(&wasm).is_err());
    }
}

// ----- write rules -----

#[test]
fn record_stores_pending_and_emits_event() {
    let t = setup();
    t.record("SHP-0280", 7);
    let i = t.s("SHP-0280");
    assert!(t.emitted(&Recorded { id: i.clone(), record_hash: t.h(7) }));
    let rec = t.c.get_record(&i).unwrap();
    assert_eq!(rec, ShipmentRecord { record_hash: t.h(7), outcome: Outcome::Pending, score: None, recorded_at: NOW, updated_at: NOW });
}

#[test]
fn hash_is_write_once() {
    let t = setup();
    t.record("SHP-1", 1);
    let (i, h2) = (t.s("SHP-1"), t.h(2));
    for h in [t.h(1), h2] {
        t.as_(&t.recorder, "record", (i.clone(), h.clone()).into_val(&t.env));
        assert_eq!(t.c.try_record(&i, &h), Err(Ok(Error::AlreadyRecorded)));
    }
    assert_eq!(t.c.get_record(&i).unwrap().record_hash, t.h(1));
}

#[test]
fn outcome_moves_once_from_pending() {
    let t = setup();
    t.env.mock_all_auths();
    t.record("SHP-1", 1);
    let i = t.s("SHP-1");
    assert_eq!(t.c.try_set_outcome(&i, &Outcome::Pending), Err(Ok(Error::BadOutcome)));
    t.env.ledger().set_timestamp(NOW + 50);
    t.c.set_outcome(&i, &Outcome::InsuredLoss);
    assert!(t.emitted(&OutcomeSet { id: i.clone(), outcome: Outcome::InsuredLoss }));
    for o in [Outcome::Repaid, Outcome::InsuredLoss, Outcome::Refunded, Outcome::Pending] {
        assert!(t.c.try_set_outcome(&i, &o).is_err());
    }
    let rec = t.c.get_record(&i).unwrap();
    assert_eq!(rec.outcome, Outcome::InsuredLoss);
    assert_eq!((rec.recorded_at, rec.updated_at), (NOW, NOW + 50));
}

#[test]
fn outcome_and_score_need_a_record() {
    let t = setup();
    t.env.mock_all_auths();
    let i = t.s("SHP-404");
    assert_eq!(t.c.try_set_outcome(&i, &Outcome::Repaid), Err(Ok(Error::NotFound)));
    assert_eq!(t.c.try_set_score(&i, &10), Err(Ok(Error::NotFound)));
}

#[test]
fn score_bounds_and_updates() {
    let t = setup();
    t.env.mock_all_auths();
    t.record("SHP-1", 1);
    let i = t.s("SHP-1");
    assert_eq!(t.c.try_set_score(&i, &101), Err(Ok(Error::BadScore)));
    t.c.set_score(&i, &0);
    t.c.set_score(&i, &100);
    assert!(t.emitted(&ScoreSet { id: i.clone(), score: 100 }));
    t.c.set_outcome(&i, &Outcome::Repaid);
    t.c.set_score(&i, &72); // the score can still move after the outcome is final
    assert_eq!(t.c.get_record(&i).unwrap().score, Some(72));
}

#[test]
fn id_length_is_checked() {
    let t = setup();
    t.env.mock_all_auths();
    let h = t.h(1);
    assert_eq!(t.c.try_record(&t.s(""), &h), Err(Ok(Error::BadId)));
    let max = "x".repeat(MAX_ID_LEN as usize);
    t.c.record(&t.s(&max), &h);
    let too_long = "x".repeat(MAX_ID_LEN as usize + 1);
    assert_eq!(t.c.try_record(&t.s(&too_long), &h), Err(Ok(Error::BadId)));
}

// ----- verify -----

#[test]
fn verify_matches_only_the_stored_hash() {
    let t = setup();
    t.record("SHP-0280", 3);
    assert!(t.c.verify(&t.s("SHP-0280"), &t.h(3)));
    assert!(!t.c.verify(&t.s("SHP-0280"), &t.h(4)));
    assert!(!t.c.verify(&t.s("SHP-0281"), &t.h(3)));
}

#[test]
fn ids_are_independent() {
    let t = setup();
    t.record("SHP-A", 1);
    t.record("SHP-B", 2);
    assert!(t.c.verify(&t.s("SHP-A"), &t.h(1)));
    assert!(t.c.verify(&t.s("SHP-B"), &t.h(2)));
}

// ----- TTL -----

#[test]
fn record_entry_lives_for_the_deal_term() {
    let t = setup();
    t.record("SHP-1", 1);
    let ttl = t.env.as_contract(&t.c.address, || t.env.storage().persistent().get_ttl(&DataKey::Record(t.s("SHP-1"))));
    assert!(ttl >= RECORD_TTL - 1, "ttl {ttl} < {RECORD_TTL}");
}

// ----- property test: write-once and outcome rules under random call sequences -----

/// Small deterministic PRNG so the test needs no extra crates and failures replay exactly.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
struct Model {
    hash: u8,
    outcome: Outcome,
    score: Option<u32>,
}

#[test]
fn property_random_sequences_respect_rules() {
    const OUTCOMES: [Outcome; 4] = [Outcome::Pending, Outcome::Repaid, Outcome::InsuredLoss, Outcome::Refunded];
    for seed in 1..=40u64 {
        let t = setup();
        t.env.mock_all_auths();
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let ids = ["A", "B", "C", "D"];
        let mut model: [Option<Model>; 4] = [None; 4];
        for step in 0..60 {
            let k = rng.below(4) as usize;
            let id = t.s(ids[k]);
            match rng.below(3) {
                0 => {
                    let b = rng.below(256) as u8;
                    let r = t.c.try_record(&id, &t.h(b));
                    match model[k] {
                        None => {
                            assert!(r.is_ok(), "seed {seed} step {step}");
                            model[k] = Some(Model { hash: b, outcome: Outcome::Pending, score: None });
                        }
                        Some(_) => assert_eq!(r, Err(Ok(Error::AlreadyRecorded)), "seed {seed} step {step}"),
                    }
                }
                1 => {
                    let o = OUTCOMES[rng.below(4) as usize];
                    let r = t.c.try_set_outcome(&id, &o);
                    let expect = match model[k] {
                        _ if o == Outcome::Pending => Err(Error::BadOutcome),
                        None => Err(Error::NotFound),
                        Some(m) if m.outcome != Outcome::Pending => Err(Error::OutcomeFinal),
                        Some(_) => Ok(()),
                    };
                    match expect {
                        Ok(()) => {
                            assert!(r.is_ok(), "seed {seed} step {step}");
                            model[k].as_mut().unwrap().outcome = o;
                        }
                        Err(e) => assert_eq!(r, Err(Ok(e)), "seed {seed} step {step}"),
                    }
                }
                _ => {
                    let s = rng.below(120) as u32;
                    let r = t.c.try_set_score(&id, &s);
                    match model[k] {
                        _ if s > MAX_SCORE => assert_eq!(r, Err(Ok(Error::BadScore))),
                        None => assert_eq!(r, Err(Ok(Error::NotFound))),
                        Some(_) => {
                            assert!(r.is_ok());
                            model[k].as_mut().unwrap().score = Some(s);
                        }
                    }
                }
            }
            for (j, m) in model.iter().enumerate() {
                let got = t.c.get_record(&t.s(ids[j]));
                match m {
                    None => assert_eq!(got, None),
                    Some(m) => {
                        let g = got.unwrap();
                        assert_eq!((g.record_hash, g.outcome, g.score), (t.h(m.hash), m.outcome, m.score), "seed {seed} step {step} id {j}");
                    }
                }
            }
        }
    }
}

// ----- documents (v2) -----

#[test]
fn documents_anchor_before_and_after_the_record_and_count_up() {
    let t = setup();
    t.env.mock_all_auths();
    assert_eq!(t.c.get_documents(&t.s("TM-1")), None);
    assert_eq!(t.anchor("TM-1", 1, DocKind::Document), 1); // open deal: no record yet
    t.record("TM-1", 9);
    assert_eq!(t.anchor("TM-1", 2, DocKind::SignedContract), 2);
    // Events are kept for the last call only: check right after the anchor.
    assert!(t.emitted(&DocumentAnchored { id: t.s("TM-1"), doc_hash: t.h(2), kind: DocKind::SignedContract, index: 2 }));
    let log = t.c.get_documents(&t.s("TM-1")).unwrap();
    assert_eq!((log.count, log.updated_at), (2, NOW));
    // The shipment record itself is untouched.
    assert_eq!(t.c.get_record(&t.s("TM-1")).unwrap().record_hash, t.h(9));
}

#[test]
fn only_recorder_can_anchor() {
    let t = setup();
    let (id, list) = (t.s("TM-1"), t.entries(&[(DocKind::Document, 1)]));
    t.as_(&t.stranger, "anchor_documents", (id.clone(), list.clone()).into_val(&t.env));
    assert!(t.c.try_anchor_documents(&id, &list).is_err());
    t.as_(&t.recorder, "anchor_documents", (id.clone(), list.clone()).into_val(&t.env));
    assert_eq!(t.c.anchor_documents(&id, &list), 1);
}

#[test]
fn anchor_checks_the_id_and_batch_size() {
    let t = setup();
    t.env.mock_all_auths();
    let one = t.entries(&[(DocKind::Document, 1)]);
    let too_long = t.s(&"x".repeat(MAX_ID_LEN as usize + 1));
    assert_eq!(t.c.try_anchor_documents(&too_long, &one), Err(Ok(Error::BadId)));
    assert_eq!(t.c.try_anchor_documents(&t.s(""), &one), Err(Ok(Error::BadId)));
    assert_eq!(t.c.try_anchor_documents(&t.s("TM-1"), &t.entries(&[])), Err(Ok(Error::BadBatch)));
    let max: std::vec::Vec<(DocKind, u8)> = (0..MAX_DOCS_PER_CALL).map(|i| (DocKind::Document, i as u8)).collect();
    assert_eq!(t.c.anchor_documents(&t.s("TM-1"), &t.entries(&max)), MAX_DOCS_PER_CALL);
    let over: std::vec::Vec<(DocKind, u8)> = (0..=MAX_DOCS_PER_CALL).map(|i| (DocKind::Document, i as u8)).collect();
    assert_eq!(t.c.try_anchor_documents(&t.s("TM-2"), &t.entries(&over)), Err(Ok(Error::BadBatch)));
}

#[test]
fn a_batch_equals_the_same_files_one_by_one_and_emits_one_event_each() {
    let t = setup();
    t.env.mock_all_auths();
    let list = [(DocKind::Document, 1), (DocKind::ContractRevision, 2), (DocKind::SignedContract, 3)];
    assert_eq!(t.c.anchor_documents(&t.s("TM-A"), &t.entries(&list)), 3);
    for (i, (k, b)) in list.iter().enumerate() {
        assert!(t.emitted(&DocumentAnchored { id: t.s("TM-A"), doc_hash: t.h(*b), kind: *k, index: i as u32 + 1 }));
    }
    for (k, b) in list {
        t.anchor("TM-B", b, k);
    }
    assert_eq!(t.c.get_documents(&t.s("TM-A")).unwrap().head, t.c.get_documents(&t.s("TM-B")).unwrap().head);
}

#[test]
fn verify_documents_needs_the_exact_ordered_list() {
    let t = setup();
    t.env.mock_all_auths();
    t.anchor("TM-1", 1, DocKind::Document);
    t.anchor("TM-1", 2, DocKind::SignedContract);
    let id = t.s("TM-1");
    let ok = [(DocKind::Document, 1), (DocKind::SignedContract, 2)];
    assert!(t.c.verify_documents(&id, &t.entries(&ok)));
    assert!(!t.c.verify_documents(&id, &t.entries(&[(DocKind::Document, 1)]))); // one missing
    assert!(!t.c.verify_documents(&id, &t.entries(&[(DocKind::SignedContract, 2), (DocKind::Document, 1)]))); // reordered
    assert!(!t.c.verify_documents(&id, &t.entries(&[(DocKind::Document, 1), (DocKind::Document, 2)]))); // wrong kind
    assert!(!t.c.verify_documents(&id, &t.entries(&[(DocKind::Document, 1), (DocKind::SignedContract, 2), (DocKind::Document, 3)]))); // extra
    // A shipment with nothing anchored matches only the empty list.
    assert!(t.c.verify_documents(&t.s("TM-2"), &t.entries(&[])));
    assert!(!t.c.verify_documents(&t.s("TM-2"), &t.entries(&[(DocKind::Document, 1)])));
}

#[test]
fn document_chain_matches_the_published_formula() {
    // head_n = sha256(head_{n-1} || kind as u32 BE || doc_hash), head_0 = 32 zero bytes.
    // Reference values computed independently (Python hashlib); the app recomputes the same.
    let t = setup();
    t.env.mock_all_auths();
    let hex = |s: &str| {
        let mut a = [0u8; 32];
        for i in 0..32 {
            a[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
        }
        BytesN::from_array(&t.env, &a)
    };
    t.anchor("TM-1", 1, DocKind::Document);
    assert_eq!(t.c.get_documents(&t.s("TM-1")).unwrap().head, hex("939168687946f988fac852f308f06890c30a94ecf617fb04ec9cec526597f2d6"));
    t.anchor("TM-1", 2, DocKind::SignedContract);
    assert_eq!(t.c.get_documents(&t.s("TM-1")).unwrap().head, hex("d59184c53c091ef1f2dd1c03ef931d7b8330e61777fccb98e704ec79fb7ae09b"));
}

#[test]
fn document_chains_are_per_shipment_and_live_for_the_deal_term() {
    let t = setup();
    t.env.mock_all_auths();
    t.anchor("TM-1", 1, DocKind::Document);
    t.anchor("TM-2", 1, DocKind::Document);
    assert_eq!(t.c.get_documents(&t.s("TM-1")), t.c.get_documents(&t.s("TM-2")));
    t.anchor("TM-1", 2, DocKind::Document);
    assert_ne!(t.c.get_documents(&t.s("TM-1")).unwrap().head, t.c.get_documents(&t.s("TM-2")).unwrap().head);
    let ttl = t.env.as_contract(&t.c.address, || t.env.storage().persistent().get_ttl(&DataKey::Docs(t.s("TM-1"))));
    assert!(ttl >= RECORD_TTL - 1, "ttl {ttl}");
}
