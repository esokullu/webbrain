# WebBrain for Safari (macOS preview)

Safari has a separate, **read-only Ask** preview. It uses a toolbar popover in
the existing browser, not a Chrome side panel. It can answer a question with
optional text from the current web page. It cannot click, fill or submit forms,
navigate, capture screenshots, read PDFs, run workflows or use Companion.
It does not replace the Chrome or Firefox builds.

You can pick Ollama or LM Studio running on the same Mac, or use an OpenRouter
API key with an OpenRouter model ID. Start the local server first: the preview
uses Ollama's OpenAI-compatible endpoint on `127.0.0.1:11434` or LM Studio's on
`127.0.0.1:1234`. If a local server rejects an extension origin, allow only the
Safari extension origin on that local server where supported, not arbitrary
origins. Keep the server bound to loopback.

The preview requests only the selected provider's origin. **Include text from
the current page** is off when you open it. If enabled, it reads bounded
top-frame page text; it does not read passwords or entries from form controls.
Avoid including a page that displays sensitive data if you don't want it sent
to the selected provider. OpenRouter questions and any included page text
leave the Mac. Local endpoints receive them on the same machine. Only provider
selection and model IDs are stored; the API key, question, page text and answer
are not stored by the extension. Keep the popover open while a model responds.

## Build a macOS development app

From the repository root:

```sh
npm run test:safari
npm run build:safari
xcrun safari-web-extension-packager "$PWD/build/safari" \
  --macos-only --no-open --app-name WebBrain --bundle-identifier one.webbrain.WebBrain \
  --project-location "$PWD/build/safari-xcode"
```

On Xcode 26.0.1, match the identifier’s final component to the app name;\notherwise the generated extension identifier may not match the app’s prefix.\nThe generated project on that version targets macOS 26.0.\n\nOn older Xcode versions the tool is named `safari-web-extension-converter`.
Open the generated Xcode project, select the WebBrain macOS app and run it with
your own development signing configuration. Enable the extension in **Safari
→ Settings → Extensions**. This is a development build, not a store release.
See [Apple’s packaging guidance](https://developer.apple.com/documentation/safariservices/packaging-a-web-extension-for-safari)
and [running instructions](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension).

## Native smoke test

1. In Safari, open a test page with a known sentence in its main text and a
   different value in a text input.
2. Open WebBrain, choose a running local model, and ask for the main sentence
   with **Include text from the current page** on. The answer should reflect
   the visible page text, not the input value. Check that the page was not
   changed.
3. Turn page inclusion off and ask again. The model should no longer receive
   any page text. Try a page Safari won't let extensions read, and confirm the
   popover reports the restriction rather than silently sending a question.
4. With a slow local model, click **Stop** and confirm the answer doesn't
   appear after cancellation. Try the cloud option only on a test page.
