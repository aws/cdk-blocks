---
'@aws-cdk-blocks/create-blocks-app': patch
---

Fix two bugs in the todo page of new apps from the `default` and `react` templates. After a dropped connection comes back, the page loads the changes it missed. In the `default` template, a checkbox or priority whose change was not saved goes back to the saved value.
