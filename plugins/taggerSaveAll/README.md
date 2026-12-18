# Tagger Save All

Adds a **Save all..** button to the scene Tagger. It asks for confirmation, then saves every scene on the page that has a
selected match, as if you had clicked each scene's own **Save** button.

- **Check scenes** to save only those. The button changes to **Save selected..**
- **Your choices are kept:** excluded fields, chosen performers, studio and tags are saved as shown.
- **Nothing is created for you.** Performers and studios set to *Skip* are not added.
- **Current page only.** Search results you haven't opened are not saved.
- **Fingerprints** are queued as with a normal save. Nothing is sent to stash-box until you click Submit.

You can stop a running batch. A summary lists any scenes that were not saved. If a scene is "not confirmed", Stash didn't
answer within 60 seconds, for example because its cover image failed to download. Check that scene before trying again.

Tested with Stash v0.32.1 and development build v0.32.1-46-g1f8b89651. The plugin relies on the Tagger's page structure,
so a future Stash release may require an update.
