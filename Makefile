.PHONY: check
check:
	nix fmt -- --ci
	cargo clippy --all-targets -- -D warnings
	lake -d lean build --wfail
	git diff --exit-code -- .leanfran lean
	test -z "$$(git ls-files --others --exclude-standard -- .leanfran lean)"
	cargo test
	cd relay && vp install --frozen-lockfile && vp run check

.PHONY: audit
audit:
	lake -d audit build --wfail

.PHONY: format
format:
	nix fmt
