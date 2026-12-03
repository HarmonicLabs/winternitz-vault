//// Winternitz Vault: the Aiken port.
////
//// The contract is `onchain/pebble/src/index.pebble`; this file is the same
//// rules in Aiken, with the same parameter, datum and redeemers, so that the
//// same transactions can be shown to both:
////
////     datum     Key          Constr 0 [ B keyHash ]
////     redeemer  AllowSpend   Constr 0 [ I ownInputIdx, I keyInputIdx ]
////               Unlock       Constr 1 [ B signature, I ownInputIdx, I outIdx, B nextKeyHash ]
////               Genesis      Constr 1 [ I genesisInputIdx, I keyOutIdx ]

use aiken/builtin
use aiken/cbor
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Input, OutputReference, Transaction}
use winternitz/wots

/// Name of the NFT that marks the key UTxO; its policy is this script.
const key_nft_name = "key"

pub type Key {
  /// blake2b_256 of the Winternitz public key that signs the next spend
  key_hash: ByteArray,
}

pub type SpendRedeemer {
  /// Any UTxO of the address but the key UTxO.
  AllowSpend { own_input_idx: Int, key_input_idx: Int }
  /// The transaction's one signature, and the rotation of the key.
  Unlock {
    signature: ByteArray,
    own_input_idx: Int,
    out_idx: Int,
    next_key_hash: ByteArray,
  }
}

pub type MintRedeemer {
  /// Never accepted: `Genesis` is constructor 1 in the Pebble contract, where
  /// the methods outside a state are numbered together, spends first.
  NotAMint
  Genesis { genesis_input_idx: Int, key_out_idx: Int }
}

/// The input a spend is validating: the redeemer says where it is.
fn own_input(
  inputs: List<Input>,
  own_ref: OutputReference,
  own_input_idx: Int,
) -> Input {
  expect Some(own) = list.at(inputs, own_input_idx)
  expect own.output_reference == own_ref
  own
}

/// True if the input at `key_input_idx` is the key UTxO of the vault whose
/// input is being validated, and is ANOTHER input: there is one NFT, so an
/// input that holds it never finds a second one to point at.
fn spent_with_key(
  inputs: List<Input>,
  own_ref: OutputReference,
  own_input_idx: Int,
  key_input_idx: Int,
) -> Bool {
  expect Some(assumed_key_input) = list.at(inputs, key_input_idx)
  expect Script(own_hash) = own_input(inputs, own_ref, own_input_idx).output.address.payment_credential
  and {
    assumed_key_input.output_reference != own_ref,
    assets.quantity_of(assumed_key_input.output.value, own_hash, key_nft_name) == 1,
  }
}

validator winternitz_vault(genesis_utxo_ref: OutputReference) {
  /// Mints the key NFT into the genesis key UTxO. The genesis UTxO can be
  /// spent once, so this runs once: the NFT is never minted again, nor burnt.
  mint(redeemer: MintRedeemer, policy_id: PolicyId, tx: Transaction) {
    expect Genesis { genesis_input_idx, key_out_idx } = redeemer
    let Transaction { inputs, outputs, mint, .. } = tx

    expect Some(genesis_input) = list.at(inputs, genesis_input_idx)
    expect Some(key_out) = list.at(outputs, key_out_idx)
    expect InlineDatum(datum) = key_out.datum
    expect Key { key_hash }: Key = datum

    and {
      genesis_input.output_reference == genesis_utxo_ref,
      assets.quantity_of(mint, policy_id, key_nft_name) == 1,
      // it starts where it will always be: at this script, under a key
      assets.quantity_of(key_out.value, policy_id, key_nft_name) == 1,
      key_out.address.payment_credential == Script(policy_id),
      bytearray.length(key_hash) == 32,
    }
  }

  spend(
    datum: Option<Data>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let Transaction { inputs, outputs, .. } = tx
    when redeemer is {
      AllowSpend { own_input_idx, key_input_idx } ->
        spent_with_key(inputs, own_ref, own_input_idx, key_input_idx)

      Unlock { signature, own_input_idx, out_idx, next_key_hash } -> {
        expect Some(key_datum) = datum
        expect Key { key_hash }: Key = key_datum

        let message = blake2b_256(
          builtin.append_bytearray(
            cbor.serialise(inputs),
            cbor.serialise(outputs),
          ),
        )

        let own_address = own_input(inputs, own_ref, own_input_idx).output.address
        expect Script(own_hash) = own_address.payment_credential
        expect Some(next_out) = list.at(outputs, out_idx)

        and {
          wots.verify(key_hash, message, signature),
          // the NFT is preserved under this address...
          next_out.address == own_address,
          assets.quantity_of(next_out.value, own_hash, key_nft_name) == 1,
          // ...with the next key, which is not this one: this one has signed
          bytearray.length(next_key_hash) == 32,
          next_key_hash != key_hash,
          next_out.datum == InlineDatum(Key { key_hash: next_key_hash }),
        }
      }
    }
  }

  else(_) {
    fail
  }
}
