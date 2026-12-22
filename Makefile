.PHONY: check
check:
	nix fmt -- --ci
	cargo clippy --all-targets -- -D warnings
	lake -d lean build --wfail
	leankeel --output text source check-source --config lean/leankeel.toml --paths lean
	@dir=$$(mktemp -d); trap 'rm -rf "$$dir"' EXIT; \
		leanfran-typescript project generate --lake-dir lean --output-dir "$$dir" --modules Lookout.Model && \
		diff -u relay/src/_lean/Lookout/Model.ts "$$dir/Lookout/Model.ts"
	cargo test
	cd relay && vp install --frozen-lockfile && vp run check && ./node_modules/.bin/wrangler deploy --dry-run

.PHONY: audit
audit:
	lake -d audit build --wfail

.PHONY: format
format:
	nix fmt
