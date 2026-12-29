import 'package:file_selector/file_selector.dart';
import 'package:flutter/foundation.dart';
import 'package:image_picker/image_picker.dart';

/// Where a document comes from
enum DocumentSource { camera, photo, file }

/// A document chosen on this device: its bytes, null when cancelled. The photos are reduced: a
/// page stays readable in a few hundred KB instead of several MB
Future<Uint8List?> pickDocument(DocumentSource source) async {
  final file = source == DocumentSource.file
      ? await openFile(acceptedTypeGroups: const [
          XTypeGroup(
            extensions: ['pdf', 'jpg', 'jpeg', 'png', 'webp'],
            mimeTypes: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
          ),
        ])
      : await ImagePicker().pickImage(
          source: source == DocumentSource.camera ? ImageSource.camera : ImageSource.gallery,
          maxWidth: 2400,
          maxHeight: 2400,
          imageQuality: 85,
          // The place where the photo was taken stays on the phone
          requestFullMetadata: false,
        );
  return file?.readAsBytes();
}
