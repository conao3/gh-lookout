.PHONY: check
check:
	nix fmt -- --ci
	! grep -rn '·' README.md AGENTS.md relay/src relay/test
	cargo clippy --all-targets -- -D warnings
	lake -d lean build --wfail
	lake -d audit build --wfail
	git diff --exit-code -- .leanfran lean
	test -z "$$(git ls-files --others --exclude-standard -- .leanfran lean)"
	cargo test
	cd relay && vp install --frozen-lockfile && vp run check

.PHONY: format
format:
	nix fmt
