.PHONY: all help test lint clean

# Prettier gets explicit paths because the sandbox masks protected files at the repository root. Add new source
# paths here.
PRETTIER_PATHS := workflow-lean-architecture.html tests
SCRIPT := $(or $(TMPDIR),/tmp)/workflow-script.js

all: lint test ## Run the static checks, then the smoke tests

help: ## List the targets
	@awk -F':.*## ' '/^[a-z]+:.*## /{printf "%-5s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

test: ## Run the smoke tests in headless Chromium, outside the sandbox, then the timing tests on their own
	node --test tests/*.test.mjs
	node --test tests/serial/

lint: ## Check the inline script's syntax and the Prettier formatting
	awk '/<script>/{f=1;next}/<\/script>/{f=0}f' workflow-lean-architecture.html > "$(SCRIPT)"
	test -s "$(SCRIPT)"
	node --check "$(SCRIPT)"
	prettier --check $(PRETTIER_PATHS)

clean: ## Delete the inline script that make lint extracts
	rm -f "$(SCRIPT)"
