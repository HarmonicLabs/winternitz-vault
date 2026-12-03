{-# LANGUAGE DerivingStrategies #-}
{-# LANGUAGE GeneralizedNewtypeDeriving #-}
{-# LANGUAGE NoImplicitPrelude #-}
{-# LANGUAGE OverloadedStrings #-}
{-# LANGUAGE PatternSynonyms #-}
{-# LANGUAGE TemplateHaskell #-}
{-# LANGUAGE ViewPatterns #-}

{-| Winternitz Vault: the Plinth port.

The contract is @onchain\/pebble\/src\/index.pebble@; this module is the same
rules in Plinth, with the same parameter, datum and redeemers, so that the
same transactions can be shown to both:

> datum     Key          Constr 0 [ B keyHash ]
> redeemer  AllowSpend   Constr 0 [ I ownInputIdx, I keyInputIdx ]
>           Unlock       Constr 1 [ B signature, I ownInputIdx, I outIdx, B nextKeyHash ]
>           Genesis      Constr 1 [ I genesisInputIdx, I keyOutIdx ]

It uses the data-backed ledger API ("PlutusLedgerApi.Data.V3"): the script
context stays @Data@ and only the fields that are looked at are decoded. -}
module WinternitzVault
  ( vault
  , compiledVault
  ) where

import PlutusLedgerApi.Data.V3 qualified as V3
import PlutusTx (CompiledCode, compile)
import PlutusTx.AsData (asData)
import PlutusTx.Builtins (serialiseData)
import PlutusTx.Builtins.Internal qualified as BI
import PlutusTx.Data.List qualified as DL
import PlutusTx.Prelude

import Wots qualified

-- | The datum of the key UTxO.
asData
  [d|
    data Key
      = -- \| blake2b_256 of the Winternitz public key that signs the next spend
        Key BuiltinByteString
      deriving newtype (ToData, UnsafeFromData)
    |]

asData
  [d|
    data SpendRedeemer
      = -- \| Any UTxO of the address but the key UTxO: own input, key input.
        AllowSpend Integer Integer
      | -- \| The transaction's one signature, and the rotation of the key:
        -- signature, own input, next key output, next key hash.
        Unlock BuiltinByteString Integer Integer BuiltinByteString
      deriving newtype (UnsafeFromData)
    |]

asData
  [d|
    data MintRedeemer
      = -- \| Never accepted: 'Genesis' is constructor 1 in the Pebble contract,
        -- where the methods outside a state are numbered together, spends first.
        NotAMint
      | -- \| genesis input, key output
        Genesis Integer Integer
      deriving newtype (UnsafeFromData)
    |]

-- | Name of the NFT that marks the key UTxO; its policy is this script.
keyNftName :: V3.TokenName
keyNftName = V3.TokenName "key"
{-# INLINEABLE keyNftName #-}

-- | The element of a data-backed list at an index: one @dropList@.
at :: (UnsafeFromData a) => DL.List a -> Integer -> a
at xs i = unsafeFromBuiltinData (BI.head (BI.drop i (DL.toBuiltinList xs)))
{-# INLINEABLE at #-}

-- | The output a spend is validating: the redeemer says where its input is.
ownOutput :: DL.List V3.TxInInfo -> V3.TxOutRef -> Integer -> V3.TxOut
ownOutput inputs ownRef ownInputIdx =
  case inputs `at` ownInputIdx of
    V3.TxInInfo {V3.txInInfoOutRef = ref, V3.txInInfoResolved = resolved} ->
      if ref == ownRef then resolved else error ()
{-# INLINEABLE ownOutput #-}

{-| True if the input at @keyInputIdx@ is the key UTxO of the vault whose input
is being validated, and is ANOTHER input: there is one NFT, so an input that
holds it never finds a second one to point at. -}
spentWithKey :: DL.List V3.TxInInfo -> V3.TxOutRef -> Integer -> Integer -> Bool
spentWithKey inputs ownRef ownInputIdx keyInputIdx =
  case inputs `at` keyInputIdx of
    V3.TxInInfo
      { V3.txInInfoOutRef = assumedKeyRef
      , V3.txInInfoResolved = V3.TxOut {V3.txOutValue = assumedKeyValue}
      } ->
        assumedKeyRef /= ownRef
          && ( case ownOutput inputs ownRef ownInputIdx of
                 V3.TxOut
                   { V3.txOutAddress =
                     V3.Address {V3.addressCredential = V3.ScriptCredential (V3.ScriptHash ownHash)}
                   } ->
                     V3.valueOf assumedKeyValue (V3.CurrencySymbol ownHash) keyNftName == 1
                 _ -> False
             )
{-# INLINEABLE spentWithKey #-}

{-| Mints the key NFT into the genesis key UTxO. The genesis UTxO can be spent
once, so this runs once: the NFT is never minted again, nor burnt. -}
genesis
  :: BuiltinData
  -> V3.CurrencySymbol
  -> DL.List V3.TxInInfo
  -> DL.List V3.TxOut
  -> V3.MintValue
  -> BuiltinData
  -> Bool
genesis genesisUtxoRef policy inputs outputs mint redeemer =
  case unsafeFromBuiltinData redeemer of
    Genesis genesisInputIdx keyOutIdx ->
      case inputs `at` genesisInputIdx of
        V3.TxInInfo {V3.txInInfoOutRef = spentRef} ->
          toBuiltinData spentRef == genesisUtxoRef
            && V3.valueOf (V3.mintValueMinted mint) policy keyNftName == 1
            -- it starts where it will always be: at this script, under a key
            && ( case outputs `at` keyOutIdx of
                   V3.TxOut
                     { V3.txOutAddress = V3.Address {V3.addressCredential = credential}
                     , V3.txOutValue = value
                     , V3.txOutDatum = V3.OutputDatum (V3.Datum datum)
                     } ->
                       V3.valueOf value policy keyNftName == 1
                         && credential == V3.ScriptCredential (V3.ScriptHash (V3.unCurrencySymbol policy))
                         && ( case unsafeFromBuiltinData datum of
                                Key keyHash ->
                                  lengthOfByteString keyHash == 32
                                    && datum == toBuiltinData (Key keyHash)
                            )
                   _ -> False
               )
    _ -> False
{-# INLINEABLE genesis #-}

spend
  :: V3.TxOutRef
  -> Maybe V3.Datum
  -> DL.List V3.TxInInfo
  -> DL.List V3.TxOut
  -> BuiltinData
  -> Bool
spend ownRef maybeDatum inputs outputs redeemer =
  case unsafeFromBuiltinData redeemer of
    AllowSpend ownInputIdx keyInputIdx ->
      spentWithKey inputs ownRef ownInputIdx keyInputIdx
    Unlock signature ownInputIdx outIdx nextKeyHash ->
      case maybeDatum of
        Just (V3.Datum keyDatum) ->
          case unsafeFromBuiltinData keyDatum of
            Key keyHash ->
              let message =
                    blake2b_256
                      ( serialiseData (toBuiltinData inputs)
                          `appendByteString` serialiseData (toBuiltinData outputs)
                      )
               in Wots.verify keyHash message signature
                    && ( case ownOutput inputs ownRef ownInputIdx of
                           V3.TxOut {V3.txOutAddress = ownAddress} ->
                             case ownAddress of
                               V3.Address {V3.addressCredential = V3.ScriptCredential (V3.ScriptHash ownHash)} ->
                                 case outputs `at` outIdx of
                                   V3.TxOut
                                     { V3.txOutAddress = nextAddress
                                     , V3.txOutValue = nextValue
                                     , V3.txOutDatum = nextDatum
                                     } ->
                                       -- the NFT is preserved under this address...
                                       nextAddress == ownAddress
                                         && V3.valueOf nextValue (V3.CurrencySymbol ownHash) keyNftName == 1
                                         -- ...with the next key, which is not this one: this one has signed
                                         && lengthOfByteString nextKeyHash == 32
                                         && nextKeyHash /= keyHash
                                         && nextDatum == V3.OutputDatum (V3.Datum (toBuiltinData (Key nextKeyHash)))
                               _ -> False
                       )
        Nothing -> False
{-# INLINEABLE spend #-}

{-| The vault of one genesis UTxO: the first argument is that UTxO's reference,
as the @Data@ the ledger uses for it; the second is the script context. -}
vault :: BuiltinData -> BuiltinData -> BuiltinUnit
vault genesisUtxoRef context =
  check $ case unsafeFromBuiltinData context of
    V3.ScriptContext
      { V3.scriptContextTxInfo =
        V3.TxInfo {V3.txInfoInputs = inputs, V3.txInfoOutputs = outputs, V3.txInfoMint = mint}
      , V3.scriptContextRedeemer = V3.Redeemer redeemer
      , V3.scriptContextScriptInfo = info
      } ->
        case info of
          V3.SpendingScript ownRef maybeDatum -> spend ownRef maybeDatum inputs outputs redeemer
          V3.MintingScript policy -> genesis genesisUtxoRef policy inputs outputs mint redeemer
          _ -> False
{-# INLINEABLE vault #-}

compiledVault :: CompiledCode (BuiltinData -> BuiltinData -> BuiltinUnit)
compiledVault = $$(compile [||vault||])
