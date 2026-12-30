Pod::Spec.new do |s|
  s.name = 'NyloOnDeviceModel'
  s.version = '1.0.0'
  s.summary = 'Chat with the language model built into iOS'
  s.description = s.summary
  s.license = { :type => 'MIT' }
  s.author = 'Nylo'
  s.homepage = 'https://github.com/NihalKA/nylo'
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.source = { :git => 'https://github.com/NihalKA/nylo.git' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  # Present from iOS 26 only; older systems must still launch Nylo.
  s.weak_frameworks = 'FoundationModels'
  s.source_files = '**/*.swift'
end
