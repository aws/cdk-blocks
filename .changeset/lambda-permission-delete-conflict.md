---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Fix stack deletes that failed with `The function could not be updated due to a concurrent update operation` (Lambda, status code 409) and had to be run again. CloudFormation deleted the `AWS::Lambda::Permission` resources of one function in parallel. They now depend on each other, so CloudFormation creates and deletes them one at a time. This includes permissions the app grants on a CDK Blocks function in the same stack.

The backend's REST API and the server and image REST APIs of `Hosting` now use one invoke permission per function instead of two per method. It lets API Gateway invoke the function from any stage, method and path of that one API; before, each permission named one method and path of the deployed stage or of the console's test stage. On the next deploy, CloudFormation creates the new permission before it removes the old ones.
