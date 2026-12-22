structure Run where
  id : Nat
  attempt : Nat
  completed : Bool
  passed : Bool
  actionRequired : Bool
  deriving DecidableEq, Repr

inductive Verdict where
  | pending
  | succeeded
  | failed
  | noCi
  | actionRequired
  deriving DecidableEq, Repr

def newest (runs : List Run) (r : Run) : Bool :=
  runs.all (fun s => s.id != r.id || s.attempt ≤ r.attempt)

def latest (runs : List Run) : List Run := runs.filter (newest runs)

def verdict (runs : List Run) (now waitStart lastEvent settle noCiAfter : Nat) : Verdict :=
  let rs := latest runs
  if rs.isEmpty then
    if waitStart + noCiAfter ≤ now then .noCi else .pending
  else if !(rs.all (fun r => r.completed || r.actionRequired)) then .pending
  else if rs.any (·.actionRequired) then .actionRequired
  else if now < lastEvent + settle then .pending
  else if rs.all (·.passed) then .succeeded
  else .failed

def passedConclusion (conclusion : String) : Bool :=
  conclusion == "success" || conclusion == "skipped" || conclusion == "neutral"

theorem max_exists : ∀ (l : List Run) (r : Run), r ∈ l →
    ∃ s ∈ l, s.id = r.id ∧ r.attempt ≤ s.attempt ∧ ∀ t ∈ l, t.id = r.id → t.attempt ≤ s.attempt
  | [], r, h => by simp at h
  | x :: xs, r, h => by
    by_cases hx : ∃ t ∈ xs, t.id = r.id
    · obtain ⟨t, ht, htid⟩ := hx
      obtain ⟨s, hs, hsid, _, hmax⟩ := max_exists xs t ht
      rw [htid] at hsid hmax
      by_cases hxs : x.id = r.id ∧ s.attempt < x.attempt
      · refine ⟨x, List.mem_cons_self, hxs.1, ?_, ?_⟩
        · rcases List.mem_cons.mp h with hr | hr
          · rw [hr]; exact Nat.le_refl _
          · have := hmax r hr rfl; omega
        · intro u hu huid
          rcases List.mem_cons.mp hu with hu' | hu'
          · rw [hu']; exact Nat.le_refl _
          · have := hmax u hu' huid; omega
      · refine ⟨s, List.mem_cons_of_mem _ hs, hsid, ?_, ?_⟩
        · rcases List.mem_cons.mp h with hr | hr
          · subst hr
            by_cases hlt : s.attempt < r.attempt
            · exact absurd ⟨rfl, hlt⟩ hxs
            · omega
          · exact hmax r hr rfl
        · intro u hu huid
          rcases List.mem_cons.mp hu with hu' | hu'
          · subst hu'
            by_cases hlt : s.attempt < u.attempt
            · exact absurd ⟨huid, hlt⟩ hxs
            · omega
          · exact hmax u hu' huid
    · have hr : r = x := by
        rcases List.mem_cons.mp h with hr | hr
        · exact hr
        · exact absurd ⟨r, hr, rfl⟩ hx
      subst hr
      refine ⟨r, List.mem_cons_self, rfl, Nat.le_refl _, ?_⟩
      intro u hu huid
      rcases List.mem_cons.mp hu with hu' | hu'
      · rw [hu']; exact Nat.le_refl _
      · exact absurd ⟨u, hu', huid⟩ hx

theorem latest_complete (runs : List Run) :
    runs.all (fun r => (latest runs).any (fun s => s.id == r.id && decide (r.attempt ≤ s.attempt))) = true := by
  rw [List.all_eq_true]
  intro r hr
  obtain ⟨s, hs, hsid, hle, hmax⟩ := max_exists runs r hr
  rw [List.any_eq_true]
  refine ⟨s, ?_, by simp [hsid, hle]⟩
  rw [latest, List.mem_filter]
  refine ⟨hs, ?_⟩
  simp only [newest, List.all_eq_true]
  intro t ht
  by_cases htid : t.id = s.id
  · have := hmax t ht (by rw [htid, hsid]); simp [this]
  · simp [htid]

theorem latest_sound (runs : List Run) :
    (latest runs).all (fun r => runs.contains r && runs.all (fun s => s.id != r.id || decide (s.attempt ≤ r.attempt))) = true := by
  rw [List.all_eq_true]
  intro r hr
  have h := List.mem_filter.mp hr
  simp only [newest] at h
  simp [h.1, h.2]

theorem verdict_succeeded_iff (runs : List Run) (now waitStart lastEvent settle noCiAfter : Nat) :
    verdict runs now waitStart lastEvent settle noCiAfter = .succeeded ↔
      (latest runs ≠ [] ∧ (latest runs).all (·.completed) = true
        ∧ (latest runs).any (·.actionRequired) = false
        ∧ lastEvent + settle ≤ now
        ∧ (latest runs).all (·.passed) = true) := by
  unfold verdict
  by_cases he : (latest runs).isEmpty = true
  · have hnil : latest runs = [] := List.isEmpty_iff.mp he
    simp [hnil]
    split <;> simp
  · have hne : latest runs ≠ [] := fun h => he (by simp [h])
    simp only [he, Bool.false_eq_true, ↓reduceIte]
    by_cases hc : (latest runs).all (fun r => r.completed || r.actionRequired) = true
    · by_cases ha : (latest runs).any (·.actionRequired) = true
      · simp [hc, ha]
      · have ha' : (latest runs).any (·.actionRequired) = false := Bool.eq_false_iff.mpr ha
        have hcomp : (latest runs).all (·.completed) = true := by
          rw [List.all_eq_true]
          intro r hr
          have h1 := List.all_eq_true.mp hc r hr
          have h2 : r.actionRequired = false := by
            cases h : r.actionRequired
            · rfl
            · exact absurd (List.any_eq_true.mpr ⟨r, hr, h⟩) ha
          simp [h2] at h1
          exact h1
        by_cases hs : now < lastEvent + settle
        · simp [hc, ha', hs, hne, hcomp]; intro h; omega
        · by_cases hp : (latest runs).all (·.passed) = true
          · simp [hc, ha', hs, hp, hne, hcomp]; omega
          · simp [hc, ha', hs, hp]
    · have hnotcomp : (latest runs).all (·.completed) = false := by
        rw [Bool.eq_false_iff]
        intro h
        apply hc
        rw [List.all_eq_true]
        intro r hr
        simp [List.all_eq_true.mp h r hr]
      simp [hc, hnotcomp]

theorem verdict_failed_iff (runs : List Run) (now waitStart lastEvent settle noCiAfter : Nat) :
    verdict runs now waitStart lastEvent settle noCiAfter = .failed ↔
      (latest runs ≠ [] ∧ (latest runs).all (·.completed) = true
        ∧ (latest runs).any (·.actionRequired) = false
        ∧ lastEvent + settle ≤ now
        ∧ (latest runs).all (·.passed) = false) := by
  unfold verdict
  by_cases he : (latest runs).isEmpty = true
  · have hnil : latest runs = [] := List.isEmpty_iff.mp he
    simp [hnil]
    split <;> simp
  · have hne : latest runs ≠ [] := fun h => he (by simp [h])
    simp only [he, Bool.false_eq_true, ↓reduceIte]
    by_cases hc : (latest runs).all (fun r => r.completed || r.actionRequired) = true
    · by_cases ha : (latest runs).any (·.actionRequired) = true
      · simp [hc, ha]
      · have ha' : (latest runs).any (·.actionRequired) = false := Bool.eq_false_iff.mpr ha
        have hcomp : (latest runs).all (·.completed) = true := by
          rw [List.all_eq_true]
          intro r hr
          have h1 := List.all_eq_true.mp hc r hr
          have h2 : r.actionRequired = false := by
            cases h : r.actionRequired
            · rfl
            · exact absurd (List.any_eq_true.mpr ⟨r, hr, h⟩) ha
          simp [h2] at h1
          exact h1
        by_cases hs : now < lastEvent + settle
        · simp [hc, ha', hs, hne, hcomp]; intro h; omega
        · by_cases hp : (latest runs).all (·.passed) = true
          · simp [hc, ha', hs, hp]
          · simp [hc, ha', hs, hp, hne, hcomp]; omega
    · have hnotcomp : (latest runs).all (·.completed) = false := by
        rw [Bool.eq_false_iff]
        intro h
        apply hc
        rw [List.all_eq_true]
        intro r hr
        simp [List.all_eq_true.mp h r hr]
      simp [hc, hnotcomp]

theorem verdict_actionRequired_iff (runs : List Run) (now waitStart lastEvent settle noCiAfter : Nat) :
    verdict runs now waitStart lastEvent settle noCiAfter = .actionRequired ↔
      (latest runs ≠ []
        ∧ (latest runs).all (fun r => r.completed || r.actionRequired) = true
        ∧ (latest runs).any (·.actionRequired) = true) := by
  unfold verdict
  by_cases he : (latest runs).isEmpty = true
  · have hnil : latest runs = [] := List.isEmpty_iff.mp he
    simp [hnil]
    split <;> simp
  · have hne : latest runs ≠ [] := fun h => he (by simp [h])
    simp only [he, Bool.false_eq_true, ↓reduceIte]
    by_cases hc : (latest runs).all (fun r => r.completed || r.actionRequired) = true
    · by_cases ha : (latest runs).any (·.actionRequired) = true
      · simp [hc, ha, hne]
      · simp [hc, ha]
        split
        · simp
        · split <;> simp
    · simp [hc]

theorem verdict_pending_of_running (runs : List Run) (now waitStart lastEvent settle noCiAfter : Nat)
    (r : Run) (hr : r ∈ latest runs) (hrun : r.completed = false) (hact : r.actionRequired = false) :
    verdict runs now waitStart lastEvent settle noCiAfter = .pending := by
  unfold verdict
  have hne : (latest runs).isEmpty = false := by
    cases h : latest runs with
    | nil => simp [h] at hr
    | cons _ _ => rfl
  have hall : (latest runs).all (fun r => r.completed || r.actionRequired) = false := by
    rw [Bool.eq_false_iff]
    intro h
    have := List.all_eq_true.mp h r hr
    simp [hrun, hact] at this
  simp [hne, hall]

theorem verdict_pending_iff (runs : List Run) (now waitStart lastEvent settle noCiAfter : Nat) :
    verdict runs now waitStart lastEvent settle noCiAfter = .pending ↔
      ((latest runs = [] ∧ now < waitStart + noCiAfter)
        ∨ (latest runs).all (fun r => r.completed || r.actionRequired) = false
        ∨ (latest runs ≠ [] ∧ (latest runs).all (·.completed) = true
          ∧ (latest runs).any (·.actionRequired) = false
          ∧ now < lastEvent + settle)) := by
  unfold verdict
  by_cases he : (latest runs).isEmpty = true
  · have hnil : latest runs = [] := List.isEmpty_iff.mp he
    simp [hnil]
  · have hne : latest runs ≠ [] := fun h => he (by simp [h])
    simp only [he, Bool.false_eq_true, ↓reduceIte]
    by_cases hc : (latest runs).all (fun r => r.completed || r.actionRequired) = true
    · by_cases ha : (latest runs).any (·.actionRequired) = true
      · simp [hc, ha, hne]
      · have ha' : (latest runs).any (·.actionRequired) = false := Bool.eq_false_iff.mpr ha
        have hcomp : (latest runs).all (·.completed) = true := by
          rw [List.all_eq_true]
          intro r hr
          have h1 := List.all_eq_true.mp hc r hr
          have h2 : r.actionRequired = false := by
            cases h : r.actionRequired
            · rfl
            · exact absurd (List.any_eq_true.mpr ⟨r, hr, h⟩) ha
          simp [h2] at h1
          exact h1
        by_cases hs : now < lastEvent + settle
        · simp [hc, ha', hs, hne, hcomp]
        · by_cases hp : (latest runs).all (·.passed) = true
          · simp [hc, ha', hs, hp, hne]
          · simp [hc, ha', hs, hp, hne]
    · have hc' : (latest runs).all (fun r => r.completed || r.actionRequired) = false :=
        Bool.eq_false_iff.mpr hc
      simp [hc']

theorem verdict_noCi_iff (runs : List Run) (now waitStart lastEvent settle noCiAfter : Nat) :
    verdict runs now waitStart lastEvent settle noCiAfter = .noCi ↔
      (latest runs = [] ∧ waitStart + noCiAfter ≤ now) := by
  unfold verdict
  by_cases he : (latest runs).isEmpty = true
  · have hnil : latest runs = [] := List.isEmpty_iff.mp he
    simp [hnil]
  · have hne : latest runs ≠ [] := fun h => he (by simp [h])
    simp only [he, Bool.false_eq_true, ↓reduceIte]
    split <;> (try split) <;> (try split) <;> (try split) <;> simp [hne]

theorem passedConclusion_iff (conclusion : String) :
    passedConclusion conclusion = true ↔
      (conclusion = "success" ∨ conclusion = "skipped" ∨ conclusion = "neutral") := by
  simp [passedConclusion, or_assoc]
