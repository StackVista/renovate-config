.PHONY: lint-json validate-presets unit-test test

# Lint JSON syntax of all preset and test fixture files
lint-json:
	@scripts/validate/lint-json.sh

# Validate presets and test fixtures using renovate-config-validator
validate-presets:
	@scripts/validate/validate-presets.sh

# Run unit tests for scripts
unit-test:
	@echo "Running unit tests..."
	@tests/scripts/test-generate-renovate-config.sh
	@tests/scripts/test-setup-target-repo.sh
	@python3 -m unittest discover -s tests/scripts -p 'test_*.py'
	@python3 -m unittest discover -s .github/actions/auto-approve-renovate -p 'test_*.py'
	@node tests/policy.cjs $(RENOVATE_DIST)
	@node tests/release-updates.cjs $(RENOVATE_DIST)
	@node tests/java-policy.cjs $(RENOVATE_DIST)
	@node tests/node-policy.cjs $(RENOVATE_DIST)
	@echo ""
	@echo "All unit tests passed."

# Run all checks
test: lint-json validate-presets unit-test
