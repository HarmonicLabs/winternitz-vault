{-| Writes the compiled script to a file, as hex.

The bytes that get hex-encoded are the 'serialiseCompiledCode' short
bytestring: the flat-encoded UPLC program wrapped in one CBOR byte string.
That is the form a PlutusV3 script has on chain (witness set / reference
script), and the form the script hash is computed over:

> script hash = blake2b_224 (0x03 <> those bytes)

Before writing anything the script is checked the way the ledger checks it for
well-formedness at protocol version 11, so a script the chain would reject
(for instance one compiled to UPLC 1.2.0, this plugin's default) never
reaches the output file. -}
module Main (main) where

import Control.Monad (unless)
import Data.ByteString qualified as BS
import Data.ByteString.Base16 qualified as Base16
import Data.ByteString.Char8 qualified as BS8
import Data.ByteString.Short qualified as SBS
import Data.Word (Word8)
import PlutusCore.Version (Version (..), plcVersion110)
import PlutusLedgerApi.Common.Versions (MajorProtocolVersion (..), vanRossemPV)
import PlutusLedgerApi.V3
  ( ScriptDecodeError
  , SerialisedScript
  , deserialiseScript
  , serialiseCompiledCode
  )
import PlutusTx.Builtins (blake2b_224, fromBuiltin, toBuiltin)
import PlutusTx.Code (getPlcNoAnn)
import System.Directory (createDirectoryIfMissing)
import System.Environment (getArgs, getProgName)
import System.Exit (die)
import System.FilePath (takeDirectory)
import UntypedPlutusCore qualified as UPLC

import Placeholder (compiledPlaceholderValidator)

main :: IO ()
main = do
  args <- getArgs
  case args of
    [outFile] -> export outFile
    _ -> do
      prog <- getProgName
      die ("usage: " ++ prog ++ " OUTPUT_FILE")

export :: FilePath -> IO ()
export outFile = do
  let code = compiledPlaceholderValidator
      UPLC.Program _ version _ = getPlcNoAnn code
      script = serialiseCompiledCode code
      bytes = SBS.fromShort script
      scriptHash = fromBuiltin (blake2b_224 (toBuiltin (BS.cons plutusV3Tag bytes)))
      refuse why = die ("refusing to write " ++ outFile ++ ": " ++ why)

  unless (version == plcVersion110) $
    refuse $
      "the script is UPLC "
        ++ showVersion version
        ++ ", expected 1.1.0 (is `-fplugin-opt Plinth.Plugin:target-version=1.1.0` set?)"

  case checkWellFormed script of
    Left err ->
      refuse $
        "not a well-formed PlutusV3 script at protocol version "
          ++ show (getMajorProtocolVersion targetProtocolVersion)
          ++ ": "
          ++ show err
    Right () -> pure ()

  createDirectoryIfMissing True (takeDirectory outFile)
  BS.writeFile outFile (Base16.encode bytes)
  putStrLn ("wrote " ++ outFile)
  putStrLn ("  UPLC version : " ++ showVersion version)
  putStrLn ("  script size  : " ++ show (BS.length bytes) ++ " bytes")
  putStrLn ("  script hash  : " ++ BS8.unpack (Base16.encode scriptHash))

{-| The ledger's own well-formedness check for a PlutusV3 script at the target
protocol version: it decodes, its UPLC version is allowed, and every builtin
it uses is available. -}
checkWellFormed :: SerialisedScript -> Either ScriptDecodeError ()
checkWellFormed script = () <$ deserialiseScript targetProtocolVersion script

-- | Preprod is at protocol version 11 (van Rossem).
targetProtocolVersion :: MajorProtocolVersion
targetProtocolVersion = vanRossemPV

-- | Language tag prepended to the script bytes before hashing: 3 = PlutusV3.
plutusV3Tag :: Word8
plutusV3Tag = 0x03

showVersion :: Version -> String
showVersion (Version major minor patch) =
  show major ++ "." ++ show minor ++ "." ++ show patch
