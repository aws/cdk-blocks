// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import 'dart:io';

/// Runs all E2E test suites against test-apps/native-bindings.
/// Set BLOCKS_URL env var to test against a deployed sandbox.
void main() async {
  final dart = Platform.resolvedExecutable;
  final testDir = '${Platform.script.resolve('.').toFilePath()}e2e';

  final tests = [
    'kv_store_test.dart',
    'todos_test.dart',
    'file_bucket_test.dart',
    'realtime_test.dart',
    'auth_basic_test.dart',
    'auth_cognito_test.dart',
    'auth_sign_up_attributes_test.dart',
    'oidc_test.dart',
    'rpc_wire_test.dart',
    'rest_tuple_params_test.dart',
    'session_restart_test.dart',
  ];

  var allPassed = true;

  for (final test in tests) {
    print('\n${'#' * 50}');
    print('# Running: $test');
    print('${'#' * 50}');

    final result = await Process.run(
      dart,
      ['run', '$testDir/$test'],
      environment: Platform.environment,
      workingDirectory: Directory.current.path,
    );

    stdout.write(result.stdout);
    stderr.write(result.stderr);

    if (result.exitCode != 0) {
      allPassed = false;
      print('\n⚠️  $test FAILED (exit ${result.exitCode})');
    }
  }

  print('\n${'=' * 50}');
  if (allPassed) {
    print('✅ ALL TEST SUITES PASSED');
  } else {
    print('❌ SOME TEST SUITES FAILED');
    exit(1);
  }
}
