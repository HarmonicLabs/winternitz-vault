{-# LANGUAGE NoImplicitPrelude #-}
{-# LANGUAGE TemplateHaskell #-}

{-| Placeholder on-chain module: a trivial PlutusV3 spending validator.

It only exists to prove the toolchain (GHC 9.6 + plutus-tx-plugin, target
UPLC 1.1.0). Replace it with the real validator.

The Plinth compiler options (target-version=1.1.0, remove-trace, ...) and the
GHC flags Plinth needs are set once, for every module of the library, in the
@plinth@ common stanza of @winternitz-plutus.cabal@. -}
module Placeholder
  ( placeholderValidator
  , compiledPlaceholderValidator
  ) where

import PlutusTx (CompiledCode, compile)
import PlutusTx.Builtins (caseInteger)
import PlutusTx.Builtins.Internal qualified as BI
import PlutusTx.Prelude (BuiltinData, BuiltinUnit, error, ($))

{-| Succeeds if and only if the script is run to spend a UTxO.

A PlutusV3 script takes exactly one argument, the script context as @Data@,
and has to return the builtin unit:

> ScriptContext = Constr 0 [txInfo, redeemer, scriptInfo]
> ScriptInfo    = Constr 0 [..]  MintingScript
>               | Constr 1 [..]  SpendingScript
>               | Constr 2..5    Rewarding / Certifying / Voting / Proposing

Nothing is decoded. The field list is walked with 'BI.unsafeCaseList', which
compiles to a one-branch UPLC @case@ on the list (head and tail in one step,
cheaper than the @headList@/@tailList@ builtins), and the constructor tag is
dispatched with a single UPLC @case@ on the integer. -}
placeholderValidator :: BuiltinData -> BuiltinUnit
placeholderValidator ctx =
  BI.casePair (BI.unsafeDataAsConstr ctx) $ \_ ctxFields ->
    BI.unsafeCaseList
      ( \_txInfo afterTxInfo ->
          BI.unsafeCaseList
            ( \_redeemer afterRedeemer ->
                BI.unsafeCaseList
                  ( \scriptInfo _ ->
                      BI.casePair (BI.unsafeDataAsConstr scriptInfo) $ \tag _ ->
                        caseInteger
                          tag
                          [ error () -- 0: MintingScript
                          , BI.unitval -- 1: SpendingScript
                          -- 2..5: no branch, so `case` fails
                          ]
                  )
                  afterRedeemer
            )
            afterTxInfo
      )
      ctxFields
{-# INLINEABLE placeholderValidator #-}

compiledPlaceholderValidator :: CompiledCode (BuiltinData -> BuiltinUnit)
compiledPlaceholderValidator = $$(compile [||placeholderValidator||])
