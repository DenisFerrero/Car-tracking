import 'phone_uploader.dart';

/// The browser doesn't share the position: no file
class FilePhoneQueueStore implements PhoneQueueStore {
  FilePhoneQueueStore(this.path);

  final String path;

  @override
  Future<String?> read() async => null;

  @override
  Future<void> write(String data) async {}

  Future<void> delete() async {}
}
