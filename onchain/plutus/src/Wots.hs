{-# LANGUAGE NoImplicitPrelude #-}

{-| Winternitz one-time signatures, w = 16, over blake2b-256.

The same algorithm, written the same way, as @onchain\/pebble\/src\/wots.pebble@:
see that file for what a key, a signature and the checksum are. -}
module Wots
  ( walk
  , digitSum
  , verify
  ) where

import PlutusTx.Builtins
  ( BuiltinByteString
  , addInteger
  , andByteString
  , appendByteString
  , blake2b_256
  , countSetBits
  , divideInteger
  , emptyByteString
  , equalsByteString
  , indexByteString
  , lessThanInteger
  , modInteger
  , multiplyInteger
  , replicateByte
  , sliceByteString
  , subtractInteger
  )
import PlutusTx.Prelude (Bool (..), Integer)

{-| @blake2b_256@ applied @15 - d@ times to @x@, for a digit @d@ in 0..15.

The hashes are written out and the digit only picks the path, with four
comparisons: @15 - d = 8 a + 4 b + 2 c + e@, and each level of the tree applies
its 8, 4, 2 or 1 hashes or does not. -}
walk :: Integer -> BuiltinByteString -> BuiltinByteString
walk d x =
  if lessThanInteger d 8
    then
      blake2b_256 (blake2b_256 (blake2b_256 (blake2b_256 (blake2b_256 (blake2b_256 (blake2b_256 (blake2b_256
        ( if lessThanInteger d 4
            then
              blake2b_256 (blake2b_256 (blake2b_256 (blake2b_256
                ( if lessThanInteger d 2
                    then blake2b_256 (blake2b_256 (if lessThanInteger d 1 then blake2b_256 x else x))
                    else (if lessThanInteger d 3 then blake2b_256 x else x)
                ))))
            else
              ( if lessThanInteger d 6
                  then blake2b_256 (blake2b_256 (if lessThanInteger d 5 then blake2b_256 x else x))
                  else (if lessThanInteger d 7 then blake2b_256 x else x)
              )
        ))))))))
    else
      ( if lessThanInteger d 12
          then
            blake2b_256 (blake2b_256 (blake2b_256 (blake2b_256
              ( if lessThanInteger d 10
                  then blake2b_256 (blake2b_256 (if lessThanInteger d 9 then blake2b_256 x else x))
                  else (if lessThanInteger d 11 then blake2b_256 x else x)
              ))))
          else
            ( if lessThanInteger d 14
                then blake2b_256 (blake2b_256 (if lessThanInteger d 13 then blake2b_256 x else x))
                else (if lessThanInteger d 15 then blake2b_256 x else x)
            )
      )
{-# INLINEABLE walk #-}

-- | How many of the bits that @mask@ selects in every byte are set in @msg@.
ones :: BuiltinByteString -> Integer -> Integer
ones msg mask = countSetBits (andByteString False msg (replicateByte 32 mask))
{-# INLINEABLE ones #-}

{-| The sum of the 64 hex digits of a 32-byte string: the count of set bits at
each of the four positions of a digit, weighted. -}
digitSum :: BuiltinByteString -> Integer
digitSum msg =
  ones msg 0x11
    `addInteger` multiplyInteger 2 (ones msg 0x22)
    `addInteger` multiplyInteger 4 (ones msg 0x44)
    `addInteger` multiplyInteger 8 (ones msg 0x88)
{-# INLINEABLE digitSum #-}

{-| The ends of the 64 chains of the message digits, from byte @i@ of the digest
on, appended to @ends@: one byte of the digest is two digits. -}
messageChains :: BuiltinByteString -> BuiltinByteString -> Integer -> BuiltinByteString -> BuiltinByteString
messageChains msg sig = go
  where
    go i ends =
      if lessThanInteger i 32
        then
          let b = indexByteString msg i
              at = multiplyInteger i 64
           in go
                (addInteger i 1)
                ( ends
                    `appendByteString` walk (divideInteger b 16) (sliceByteString at 32 sig)
                    `appendByteString` walk (modInteger b 16) (sliceByteString (addInteger at 32) 32 sig)
                )
        else ends
{-# INLINEABLE messageChains #-}

{-| True if @sig@ is the signature of the 32-byte digest @msg@ by the key whose
hash is @keyHash@.

@sig@ is not checked to be 2144 bytes: a shorter one leaves some chain end
shorter than 32 bytes, and then the ends cannot hash to @keyHash@; bytes past
2144 are never read. -}
verify :: BuiltinByteString -> BuiltinByteString -> BuiltinByteString -> Bool
verify keyHash msg sig =
  -- 64 * 15 - digitSum: at most 960, three hex digits
  let checksum = subtractInteger 960 (digitSum msg)
      ends =
        messageChains msg sig 0 emptyByteString
          `appendByteString` walk (divideInteger checksum 256) (sliceByteString 2048 32 sig)
          `appendByteString` walk (modInteger (divideInteger checksum 16) 16) (sliceByteString 2080 32 sig)
          `appendByteString` walk (modInteger checksum 16) (sliceByteString 2112 32 sig)
   in equalsByteString (blake2b_256 ends) keyHash
{-# INLINEABLE verify #-}
