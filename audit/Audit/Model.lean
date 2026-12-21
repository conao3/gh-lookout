import Leanassay
import Lookout.Model

open Plausible

set_option assay.failOnHole true
set_option assay.timeout 60000

private def runIndex : Gen Nat :=
  Gen.frequency Gen.chooseNat [(9, Gen.choose Nat 0 1 (by decide)), (1, Gen.chooseNat)]

private instance : Arbitrary Run where
  arbitrary := do
    return {
      id := ← runIndex
      attempt := ← runIndex
      completed := ← Arbitrary.arbitrary
      passed := ← Arbitrary.arbitrary
      actionRequired := ← Arbitrary.arbitrary
    }

#assay latest using latest_complete latest_sound
#assay verdict
#assay passedConclusion
