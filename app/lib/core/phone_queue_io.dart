import 'dart:io';

import 'phone_uploader.dart';

/// The queue in a file, replaced in one step (a copy written next to it, then renamed): a
/// crash leaves the old queue or the new one, never half of it
class FilePhoneQueueStore implements PhoneQueueStore {
  FilePhoneQueueStore(this.path);

  final String path;

  @override
  Future<String?> read() async {
    final file = File(path);
    return await file.exists() ? file.readAsString() : null;
  }

  @override
  Future<void> write(String data) async {
    final temporary = File('$path.tmp');
    await temporary.writeAsString(data, flush: true);
    await temporary.rename(path);
  }

  /// Sharing stopped by the user: the fixes not sent go with it
  Future<void> delete() async {
    final file = File(path);
    if (await file.exists()) await file.delete();
  }
}
