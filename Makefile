.PHONY: up app build dmg install css watch clean

APP := dist/mac-$(shell uname -m | sed 's/x86_64/x64/')/versionrunner.app

node_modules: package.json package-lock.json
	npm install
	@touch node_modules

install: node_modules

# public/app.css from ui/app.css (Tailwind).
css: node_modules
	npm run build:css

watch: node_modules
	npm run watch:css

# UI in the browser, http://localhost:4400.
up: node_modules
	npm start

# The Mac app, from the sources.
app: node_modules
	npm run app

# versionrunner.app in dist/, with the server inside.
build: node_modules
	npm run build
	@echo "Built $(APP). Install: cp -R $(APP) /Applications/"

# A .dmg to share, in dist/.
dmg: node_modules
	npm run build:css
	npx electron-builder --mac dmg

clean:
	rm -rf dist
